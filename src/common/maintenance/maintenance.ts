import {
  CanActivate,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';

/**
 * STUB-wide maintenance mode, switched on while the leave year-end run is in progress (ST-313).
 * shortcut: in-memory flag, so it only covers the instance doing the run; move it to the DB
 * (e.g. leave_year_runs.status = 'running') if the API ever runs on more than one container.
 */
export const maintenanceState = {
  active: false,
  message: '',
};

export function startMaintenance(message: string) {
  maintenanceState.active = true;
  maintenanceState.message = message;
}

export function endMaintenance() {
  maintenanceState.active = false;
  maintenanceState.message = '';
}

/** Global guard: every request gets 503 while maintenance is on. */
@Injectable()
export class MaintenanceGuard implements CanActivate {
  canActivate(): boolean {
    if (maintenanceState.active) {
      throw new ServiceUnavailableException({
        statusCode: 503,
        maintenance: true,
        message: maintenanceState.message,
      });
    }
    return true;
  }
}
