import {
  distanceMeters,
  ensureDatabase,
  getD1,
  getSessionFromRequest,
  pickBestSample,
  restoreEmployeeDevice,
  sha256Hex,
  type GpsSample,
} from "../../../../db/runtime";
import {
  calculateAttendanceTotals,
  isOpenAttendanceStillActive,
  localDayOfWeek,
  localWorkDate,
  type AttendanceSchedule,
} from "../../../../db/attendance-calculations";

type ClockPayload = {
  employeeId?: string;
  workDate?: string;
  action?: "clock_in" | "clock_out";
  qrToken?: string;
  deviceFingerprint?: string;
  deviceModel?: string;
  samples?: GpsSample[];
};

type WarehouseRow = {
  id: string;
  name: string;
  latitude: number;
  longitude: number;
  allowed_radius_meters: number;
  timezone: string;
};

type AttendanceRow = {
  id: string | null;
  work_date: string;
  clock_in_at: string | null;
  clock_out_at: string | null;
  late_minutes: number;
  overtime_minutes: number;
  total_minutes: number;
};

type ScheduleRow = AttendanceSchedule;

const MAX_GPS_ACCURACY_METERS = 30;
const GPS_SAMPLE_MAX_AGE_MS = 15000;
const HALF_DAY_REQUIRED_MINUTES = 240;

export async function POST(request: Request) {
  try {
    const payload = (await request.json()) as ClockPayload;
    const validation = validatePayload(payload);
    if (validation) return json(request, { error: validation }, 400);

    const db = getD1();
    await ensureDatabase(db);
    const session = await getSessionFromRequest(db, request);
    if (session?.role !== "employee" || !session.employee_id) {
      return json(request, { error: "Employee login is required." }, 401);
    }
    if (payload.employeeId && payload.employeeId !== session.employee_id) {
      return json(request, { error: "Employees can only clock their own attendance." }, 403);
    }
    payload.employeeId = session.employee_id;

    const qrHash = await sha256Hex(payload.qrToken!);
    const warehouse = await db
      .prepare(
        `SELECT w.id, w.name, w.latitude, w.longitude, w.allowed_radius_meters, w.timezone
         FROM qr_codes q
         JOIN warehouses w ON w.id = q.warehouse_id
         WHERE q.token_hash = ? AND q.is_active = 1`,
      )
      .bind(qrHash)
      .first<WarehouseRow>();

    if (!warehouse) {
      return json(request, { error: "Invalid warehouse QR code." }, 403);
    }

    const freshSamples = freshGpsSamples(payload.samples!);
    if (freshSamples.length < 5) {
      return json(request, { error: "Unable to verify fresh GPS location. Please enable phone GPS and try again." }, 400);
    }
    const bestSample = pickBestSample(freshSamples);
    const distance = distanceMeters(
      bestSample.latitude,
      bestSample.longitude,
      warehouse.latitude,
      warehouse.longitude,
    );

    const allowedDistance = warehouse.allowed_radius_meters;

    if (bestSample.accuracy > MAX_GPS_ACCURACY_METERS || distance > allowedDistance) {
      return json(
        request,
        {
          error:
            `Unable to verify location. GPS accuracy ${Math.round(bestSample.accuracy)}m, distance ${Math.round(distance)}m, allowed ${Math.round(allowedDistance)}m.`,
          accuracy: bestSample.accuracy,
          distance,
          allowedDistance,
        },
        403,
      );
    }

    const employee = await db
      .prepare("SELECT id, employee_code, full_name, phone FROM employees WHERE id = ? AND status = 'active'")
      .bind(payload.employeeId)
      .first<{ id: string; employee_code: string; full_name: string; phone: string | null }>();

    if (!employee) {
      return json(request, { error: "Employee account is inactive or missing." }, 404);
    }

    const now = new Date();
    const timestamp = now.toISOString();
    const timeZone = warehouse.timezone || "Asia/Kuala_Lumpur";
    const workDate = localWorkDate(timestamp, timeZone);
    const todaysSchedule = await loadSchedule(db, warehouse.id, localDayOfWeek(timestamp, timeZone));
    const activeOpenRecord = await findActiveShiftRecord(db, payload.employeeId, timestamp, timeZone);
    const todaysQrRecord = await findQrAttendanceForDate(db, payload.employeeId, workDate);
    const targetDate = activeOpenRecord?.work_date ?? workDate;
    if (payload.workDate !== undefined && payload.workDate !== targetDate) {
      return json(request, { error: "The attendance work date has changed. Please try again." }, 409);
    }
    if (todaysQrRecord?.clock_out_at || activeOpenRecord?.clock_out_at) {
      return json(request, { error: "You have already clocked out for this work date." }, 409);
    }

    // A missing clock-in must never register a new phone as part of clocking out.
    if (payload.action === "clock_out" && !activeOpenRecord && !todaysQrRecord?.clock_in_at) {
      const registered = await db.prepare(
        "SELECT id FROM devices WHERE employee_id = ? AND device_fingerprint = ? AND status = 'registered'",
      ).bind(employee.id, payload.deviceFingerprint).first();
      if (!registered) return json(request, { error: "Use your registered phone to clock out." }, 403);
    }
    const device = await restoreEmployeeDevice(db, employee, payload.deviceFingerprint!, payload.deviceModel!);
    if ("error" in device) return json(request, { error: device.error }, 403);

    const ip = request.headers.get("cf-connecting-ip") ?? "local";

    if (payload.action === "clock_in") {
      if (activeOpenRecord) {
        return json(request, {
          ok: true,
          action: "clock_in_existing",
          timestamp,
          clockInAt: activeOpenRecord.clock_in_at,
          distance,
          accuracy: bestSample.accuracy,
        });
      }
      if (todaysQrRecord?.clock_in_at) {
        return json(request, {
          ok: true,
          action: "clock_in_existing",
          timestamp,
          clockInAt: todaysQrRecord.clock_in_at,
          distance,
          accuracy: bestSample.accuracy,
        });
      }

      const lateMinutes = calculateAttendanceTotals(timestamp, timestamp, todaysSchedule, timeZone).lateMinutes;
      const status = lateMinutes > 0 ? "late" : "present";
      const attendanceId = todaysQrRecord?.id || crypto.randomUUID();

      let write;
      if (todaysQrRecord?.id) {
        write = await db
          .prepare(
            `UPDATE attendance
             SET clock_in_at = ?, clock_out_at = NULL, total_minutes = 0, late_minutes = ?,
                 early_leave_minutes = 0, overtime_minutes = 0, status = ?,
                 clock_in_latitude = ?, clock_in_longitude = ?, clock_in_accuracy = ?,
                 clock_in_distance_meters = ?, device_id = ?, device_model = ?, ip_address = ?,
                 source = 'qr_gps', updated_at = CURRENT_TIMESTAMP
             WHERE id = ? AND employee_id = ? AND work_date = ?
               AND clock_in_at IS NULL AND clock_out_at IS NULL`,
          )
          .bind(
            timestamp,
            lateMinutes,
            status,
            bestSample.latitude,
            bestSample.longitude,
            bestSample.accuracy,
            distance,
            device.id,
            payload.deviceModel,
            ip,
            attendanceId,
            payload.employeeId,
            workDate,
          )
          .run();
      } else {
        write = await db
          .prepare(
            `INSERT INTO attendance
             (id, employee_id, warehouse_id, work_date, clock_in_at, late_minutes, status,
              clock_in_latitude, clock_in_longitude, clock_in_accuracy, clock_in_distance_meters,
              device_id, device_model, ip_address)
             SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
             WHERE NOT EXISTS (SELECT 1 FROM attendance WHERE employee_id = ? AND work_date = ?
                               AND source IN ('qr_gps', 'admin_adjustment'))`,
          )
          .bind(
            attendanceId,
            payload.employeeId,
            warehouse.id,
            workDate,
            timestamp,
            lateMinutes,
            status,
            bestSample.latitude,
            bestSample.longitude,
            bestSample.accuracy,
            distance,
            device.id,
            payload.deviceModel,
            ip,
            payload.employeeId,
            workDate,
          )
          .run();
      }

      if (!write.meta.changes) return json(request, { error: "Attendance has already changed." }, 409);
      await writeAudit(db, session.user_id, "clock_in", "attendance", attendanceId, null, { timestamp });
      await archiveReportFieldMarkers(db, payload.employeeId, workDate, "in");
      return json(request, { ok: true, action: "clock_in", workDate, timestamp, distance, accuracy: bestSample.accuracy });
    }

    // The date query also returns a blank row when there has been no punch yet.
    const existing = activeOpenRecord ?? todaysQrRecord;
    if (!existing) return json(request, { error: "Attendance date unavailable." }, 409);
    const clockInClearedByAdmin = await hasClearedReportFieldMarker(db, payload.employeeId, existing.work_date, "in");
    let totals = { totalMinutes: 0, lateMinutes: 0, earlyLeaveMinutes: 0, overtimeMinutes: 0 };
    let lateMinutes = 0;
    let status = "pending_review";
    if (existing.clock_in_at && !clockInClearedByAdmin) {
      const schedule = await loadSchedule(db, warehouse.id, localDayOfWeek(existing.clock_in_at, timeZone));
      const previousRegularMinutes = existing.id ? await getPreviousRegularMinutes(db, payload.employeeId, existing.work_date, existing.id) : 0;
      totals = calculateAttendanceTotals(existing.clock_in_at, timestamp, schedule, timeZone, { previousRegularMinutes });
      const halfDayLeave = await hasApprovedHalfDayLeave(db, payload.employeeId, existing.work_date);
      const halfDayShortMinutes = halfDayLeave ? Math.max(0, HALF_DAY_REQUIRED_MINUTES - totals.totalMinutes) : 0;
      lateMinutes = Math.max(Number(existing.late_minutes || totals.lateMinutes), halfDayShortMinutes);
      status = lateMinutes > 0 ? "late" : totals.earlyLeaveMinutes > 0 ? "early_leave" : "present";
    }

    let write;
    const attendanceId = existing.id || crypto.randomUUID();
    if (existing.id) {
      write = await db
        .prepare(
          `UPDATE attendance
           SET clock_in_at = CASE WHEN ? THEN NULL ELSE clock_in_at END,
               clock_out_at = ?, total_minutes = ?, late_minutes = ?, early_leave_minutes = ?,
               overtime_minutes = ?, status = ?, clock_out_latitude = ?, clock_out_longitude = ?,
               clock_out_accuracy = ?, clock_out_distance_meters = ?, source = 'qr_gps', updated_at = CURRENT_TIMESTAMP
           WHERE id = ? AND employee_id = ? AND work_date = ?
             AND clock_out_at IS NULL AND clock_in_at IS ?`,
        )
        .bind(
          clockInClearedByAdmin ? 1 : 0,
          timestamp,
          totals.totalMinutes,
          lateMinutes,
          totals.earlyLeaveMinutes,
          totals.overtimeMinutes,
          status,
          bestSample.latitude,
          bestSample.longitude,
          bestSample.accuracy,
          distance,
          attendanceId,
          payload.employeeId,
          existing.work_date,
          existing.clock_in_at,
        )
        .run();
    } else {
      write = await db
        .prepare(
          `INSERT INTO attendance
           (id, employee_id, warehouse_id, work_date, clock_in_at, clock_out_at,
            total_minutes, late_minutes, early_leave_minutes, overtime_minutes, status,
            clock_out_latitude, clock_out_longitude, clock_out_accuracy, clock_out_distance_meters,
            device_id, device_model, ip_address)
           SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
           WHERE NOT EXISTS (SELECT 1 FROM attendance WHERE employee_id = ? AND work_date = ?
                             AND source IN ('qr_gps', 'admin_adjustment'))`,
        )
        .bind(
          attendanceId,
          payload.employeeId,
          warehouse.id,
          existing.work_date,
          existing.clock_in_at,
          timestamp,
          totals.totalMinutes,
          lateMinutes,
          totals.earlyLeaveMinutes,
          totals.overtimeMinutes,
          status,
          bestSample.latitude,
          bestSample.longitude,
          bestSample.accuracy,
          distance,
          device.id,
          payload.deviceModel,
          ip,
          payload.employeeId,
          existing.work_date,
        )
        .run();
    }

    if (!write.meta.changes) return json(request, { error: "Attendance has already changed." }, 409);
    await archiveReportFieldMarkers(db, payload.employeeId, existing.work_date, "out");
    await writeAudit(db, session.user_id, "clock_out", "attendance", attendanceId, null, { timestamp });
    return json(request, { ok: true, action: "clock_out", workDate: targetDate, timestamp, distance, accuracy: bestSample.accuracy, totals });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unexpected error";
    return json(request, { error: message }, 500);
  }
}

export async function OPTIONS(request: Request) {
  return new Response(null, { status: 204, headers: corsHeaders(request) });
}

function validatePayload(payload: ClockPayload) {
  if (!payload.employeeId) return "employeeId is required.";
  if (payload.action !== "clock_in" && payload.action !== "clock_out") {
    return "action must be clock_in or clock_out.";
  }
  if (!payload.qrToken) return "qrToken is required.";
  if (!payload.deviceFingerprint) return "deviceFingerprint is required.";
  if (!payload.deviceModel) return "deviceModel is required.";
  if (!payload.samples || payload.samples.length < 5) {
    return "Minimum 5 GPS samples are required.";
  }
  return null;
}

function freshGpsSamples(samples: GpsSample[]) {
  const now = Date.now();
  return samples.filter((sample) => {
    const timestamp = typeof sample.timestamp === "number" ? sample.timestamp : Date.parse(String(sample.timestamp || ""));
    return (
      Number.isFinite(sample.latitude) &&
      Number.isFinite(sample.longitude) &&
      Number.isFinite(sample.accuracy) &&
      Number.isFinite(timestamp) &&
      now - timestamp <= GPS_SAMPLE_MAX_AGE_MS
    );
  });
}

async function loadSchedule(db: D1Database, warehouseId: string, dayOfWeek: number) {
  return db
    .prepare(
      "SELECT start_time, end_time, overtime_starts_at, is_off_day FROM working_schedule WHERE warehouse_id = ? AND day_of_week = ?",
    )
    .bind(warehouseId, dayOfWeek)
    .first<ScheduleRow>();
}

async function findActiveShiftRecord(
  db: D1Database,
  employeeId: string,
  timestamp: string,
  timeZone: string,
) {
  const today = localWorkDate(timestamp, timeZone);
  const existing = await db
    .prepare(
      `SELECT id, work_date, clock_in_at, clock_out_at
       FROM attendance
       WHERE employee_id = ?
         AND source = 'qr_gps'
         AND clock_in_at IS NOT NULL
         AND (clock_out_at IS NULL OR work_date = date(?, '-1 day'))
       ORDER BY work_date DESC, updated_at DESC, clock_in_at DESC
       LIMIT 1`,
    )
    .bind(employeeId, today)
    .first<AttendanceRow>();

  if (!existing || !isOpenAttendanceStillActive(existing.work_date, timestamp, timeZone)) return null;
  // Retain a just-finished overnight shift only until the existing morning cutoff.
  if (existing.clock_out_at && localWorkDate(existing.clock_out_at, timeZone) !== today) return null;
  return existing;
}

async function findQrAttendanceForDate(db: D1Database, employeeId: string, workDate: string) {
  return db
    .prepare(
      `WITH day_key AS (
         SELECT ? AS work_date
       ),
       qr_row AS (
         SELECT id, work_date, clock_in_at, clock_out_at, late_minutes, overtime_minutes, total_minutes
         FROM attendance
         WHERE employee_id = ?
           AND work_date = ?
           AND source IN ('qr_gps', 'admin_adjustment')
         ORDER BY updated_at DESC, clock_in_at DESC, clock_out_at DESC
         LIMIT 1
       ),
       field_overrides AS (
         SELECT MAX(CASE WHEN source = 'admin_report_edit_in' THEN 1 ELSE 0 END) AS has_clock_in_override,
                MAX(CASE WHEN source = 'admin_report_edit_in' THEN clock_in_at END) AS override_clock_in_at,
                MAX(CASE WHEN source = 'admin_report_edit_out' THEN 1 ELSE 0 END) AS has_clock_out_override,
                MAX(CASE WHEN source = 'admin_report_edit_out' THEN clock_out_at END) AS override_clock_out_at
         FROM attendance
         WHERE employee_id = ?
           AND work_date = ?
           AND source IN ('admin_report_edit_in', 'admin_report_edit_out')
       )
       SELECT q.id,
              d.work_date,
              CASE WHEN COALESCE(f.has_clock_in_override, 0) = 1 THEN f.override_clock_in_at ELSE q.clock_in_at END AS clock_in_at,
              CASE WHEN COALESCE(f.has_clock_out_override, 0) = 1 THEN f.override_clock_out_at ELSE q.clock_out_at END AS clock_out_at,
              COALESCE(q.late_minutes, 0) AS late_minutes,
              COALESCE(q.overtime_minutes, 0) AS overtime_minutes,
              COALESCE(q.total_minutes, 0) AS total_minutes
       FROM day_key d
       LEFT JOIN qr_row q ON q.work_date = d.work_date
       LEFT JOIN field_overrides f`,
    )
    .bind(workDate, employeeId, workDate, employeeId, workDate)
    .first<AttendanceRow>();
}

async function archiveReportFieldMarkers(db: D1Database, employeeId: string, workDate: string, field: "in" | "out") {
  const source = field === "in" ? "admin_report_edit_in" : "admin_report_edit_out";
  await db
    .prepare(
      `UPDATE attendance
       SET source = 'admin_report_edit_archived', updated_at = CURRENT_TIMESTAMP
       WHERE employee_id = ? AND work_date = ? AND source = ?`,
    )
    .bind(employeeId, workDate, source)
    .run();
}

async function hasClearedReportFieldMarker(db: D1Database, employeeId: string, workDate: string, field: "in" | "out") {
  const source = field === "in" ? "admin_report_edit_in" : "admin_report_edit_out";
  const column = field === "in" ? "clock_in_at" : "clock_out_at";
  const marker = await db
    .prepare(
      `SELECT id
       FROM attendance
       WHERE employee_id = ? AND work_date = ? AND source = ? AND ${column} IS NULL
       LIMIT 1`,
    )
    .bind(employeeId, workDate, source)
    .first<{ id: string }>();
  return Boolean(marker);
}

async function getPreviousRegularMinutes(
  db: D1Database,
  employeeId: string,
  workDate: string,
  currentAttendanceId: string,
) {
  const rows = await db
    .prepare(
      `SELECT total_minutes, overtime_minutes
       FROM attendance
       WHERE employee_id = ? AND work_date = ? AND id <> ? AND clock_out_at IS NOT NULL`,
    )
    .bind(employeeId, workDate, currentAttendanceId)
    .all<{ total_minutes: number; overtime_minutes: number }>();

  return (rows.results ?? []).reduce(
    (total, row) => total + Math.max(0, Number(row.total_minutes || 0) - Number(row.overtime_minutes || 0)),
    0,
  );
}

async function hasApprovedHalfDayLeave(db: D1Database, employeeId: string, workDate: string) {
  const request = await db
    .prepare(
      `SELECT id
       FROM leave_requests
       WHERE employee_id = ? AND leave_date = ? AND duration = 'half_day' AND status = 'approved'
       LIMIT 1`,
    )
    .bind(employeeId, workDate)
    .first<{ id: string }>();

  return Boolean(request);
}

async function writeAudit(
  db: D1Database,
  actorUserId: string,
  action: string,
  entityType: string,
  entityId: string,
  beforeJson: unknown,
  afterJson: unknown,
) {
  await db
    .prepare(
      "INSERT INTO audit_logs (id, actor_user_id, action, entity_type, entity_id, before_json, after_json) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(
      crypto.randomUUID(),
      actorUserId,
      action,
      entityType,
      entityId,
      beforeJson ? JSON.stringify(beforeJson) : null,
      JSON.stringify(afterJson),
    )
    .run();
}

function json(request: Request, data: unknown, status = 200) {
  return Response.json(data, { status, headers: corsHeaders(request) });
}

function corsHeaders(request: Request) {
  const origin = request.headers.get("origin") || "*";
  const requestHeaders = request.headers.get("access-control-request-headers");
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-methods": "POST, OPTIONS",
    "access-control-allow-headers": requestHeaders || "Content-Type, Authorization",
    "access-control-max-age": "86400",
    vary: "Origin",
  };
}
