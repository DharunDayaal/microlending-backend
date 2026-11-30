import { AppError } from "../../shared/errors/AppError";
import { hashPassword } from "../auth/password";
import { PG_UNIQUE_VIOLATION_ERROR_CODE } from "../../shared/constants";
import { withTransaction } from "../../config/database";
import * as Repo from "./employee.repository";
import { revokeSessionsRepo } from "../profile/profile.repository";
import type { EmployeeDetail } from "./employee.types";
import type { ListEmployeesQuerySchema } from "./employee.schema";
import type { CreateEmployeeSchema } from "./employee.schema";
import { calculateTotalWeeks } from "../loans/loan.utils";
import { getSettings } from "../settings/settings.service";
import type { AdminUserPublic, RequestingUser } from "../auth/auth.types";
import { AUDIT } from "../audit/audit.actions";
import { recordAudit } from "../audit/audit.service";
import { findActiveAdminRepo } from "../users/user.repository";

type AuditMeta = Record<string, unknown>;

/**
 * ADMIN       -> only employees whose admin_id is the caller
 * SUPER_ADMIN -> every employee (optionally one team via admin_id)
 * USER        -> no access
 */
function requireManager(user: RequestingUser): void {
  if (user.role === "USER") {
    throw new AppError(403, "You don't have permission to manage employees");
  }
}

/** Loads an employee the caller may manage; 404 for anything else. */
async function loadManaged(user: RequestingUser, id: string) {
  requireManager(user);
  const row = await Repo.findEmployeeRepo(id);
  const outOfScope =
    !row ||
    row.role !== "USER" ||
    (user.role === "ADMIN" && row.admin_id !== user.id);
  if (outOfScope) throw new AppError(404, "Employee not found");
  return row;
}

export async function listEmployees(
  user: RequestingUser,
  q: ListEmployeesQuerySchema,
) {
  requireManager(user);
  return Repo.listEmployeesRepo({
    adminId: user.role === "ADMIN" ? user.id : q.admin_id,
    status: q.status,
    search: q.search,
    page: q.page,
    limit: q.limit,
  });
}

export async function createEmployee(
  payload: CreateEmployeeSchema,
  creator: RequestingUser,
  meta?: Record<string, unknown>,
): Promise<AdminUserPublic> {
  const passwordHash = await hashPassword(payload.password);
  let adminId: string;
  if (creator.role === "ADMIN") {
    adminId = creator.id; // admins always create in their own team
  } else if (creator.role === "SUPER_ADMIN") {
    if (!payload.admin_id) {
      throw new AppError(400, "admin_id is required for super admins");
    }
    if (!(await findActiveAdminRepo(payload.admin_id))) {
      throw new AppError(404, "Admin not found");
    }
    adminId = payload.admin_id;
  } else {
    throw new AppError(403, "You don't have permission to create employees");
  }
  const { schedule } = await getSettings();
  try {
    const employee = await withTransaction(async (client) => {
      const created = await Repo.createEmployeeRepo(
        {
          user_name: payload.user_name,
          phone_number: payload.phone_number,
          email: payload.email,
          password_hash: passwordHash,
          admin_id: adminId,
          default_upfront_fee_percentage:
            payload.default_upfront_fee_percentage,
          default_interest_percentage: payload.default_interest_percentage,
          default_total_months: payload.default_total_months,
          default_total_weeks: calculateTotalWeeks(
            payload.default_total_months,
            schedule.weeks_per_month,
          ),
        },
        client,
      );

      await recordAudit(client, {
        action: AUDIT.EMPLOYEE_CREATED,
        actor_id: creator.id,
        target_id: created.id,
        owning_admin_id: creator.id,
        new_value: {
          user_name: created.user_name,
          phone_number: created.phone_number,
          email: created.email,
          is_verified: created.is_verified,
          is_active: created.is_active,
          default_upfront_fee_percentage:
            payload.default_upfront_fee_percentage,
          default_interest_percentage: payload.default_interest_percentage,
          default_total_months: payload.default_total_months,
        },
        meta,
      });
      return created;
    });
    const { password_hash: _passwordHash, ...publicEmployee } = employee;
    return publicEmployee;
  } catch (error) {
    if ((error as { code?: string }).code === PG_UNIQUE_VIOLATION_ERROR_CODE) {
      throw new AppError(409, "Email or phone number is already registered");
    }
    throw error;
  }
}

export async function getEmployee(
  user: RequestingUser,
  id: string,
): Promise<EmployeeDetail> {
  await loadManaged(user, id);
  const detail = await Repo.getEmployeeDetailRepo(id);
  if (!detail) throw new AppError(404, "Employee not found");
  return detail;
}

async function setFlag(
  user: RequestingUser,
  id: string,
  flag: "is_verified" | "is_active",
  value: boolean,
  meta?: Record<string, unknown>,
): Promise<EmployeeDetail> {
  const before = await loadManaged(user, id);

  await withTransaction(async (client) => {
    const changed = await Repo.setEmployeeFlagRepo(client, id, flag, value);
    if (!changed) return; // already had that value: no write, no log

    // a deactivated employee must not keep refreshing a session
    const revoked = flag === "is_active" && !value;
    if (revoked) {
      await revokeSessionsRepo(client, id, null);
    }

    await recordAudit(client, {
      action:
        flag === "is_verified"
          ? AUDIT.EMPLOYEE_VERIFICATION_CHANGED
          : AUDIT.EMPLOYEE_ACTIVE_CHANGED,
      actor_id: user.id,
      target_id: id,
      owning_admin_id: before.admin_id,
      old_value: { [flag]: !value },
      new_value: { [flag]: value },
      meta: { ...meta, ...(revoked ? { sessions_revoked: true } : {}) },
    });
  });
  return getEmployee(user, id);
}

export const setEmployeeVerification = (
  user: RequestingUser,
  id: string,
  isVerified: boolean,
  meta?: Record<string, unknown>,
) => setFlag(user, id, "is_verified", isVerified, meta);

export const setEmployeeActive = (
  user: RequestingUser,
  id: string,
  isActive: boolean,
  meta?: Record<string, unknown>,
) => setFlag(user, id, "is_active", isActive, meta);
