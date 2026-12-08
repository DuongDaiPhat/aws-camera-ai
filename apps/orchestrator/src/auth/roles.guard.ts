import {
  Injectable,
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import type { AuthenticatedRequest } from './jwt-auth.guard';
import { ROLES_KEY } from './roles.decorator';
import type { UserRole } from './auth.types';
import { isSystemAdmin, SYSTEM_ADMIN_REQUIRED } from './system-admin';

@Injectable()
export class RolesGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    @Optional() private readonly config?: ConfigService,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    const requiredRoles = this.reflector.getAllAndOverride<UserRole[]>(ROLES_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);

    const systemAdminRequired = this.reflector.getAllAndOverride<boolean>(SYSTEM_ADMIN_REQUIRED, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!systemAdminRequired && !requiredRoles?.length) {
      return true;
    }

    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const userRole = request.auth?.role;

    const configuredSystemAdmins = this.config?.get<string>('SYSTEM_ADMIN_EMAILS');

    if (
      (systemAdminRequired && !isSystemAdmin(request.auth, configuredSystemAdmins)) ||
      (requiredRoles?.length && (!userRole || !requiredRoles.includes(userRole)))
    ) {
      throw new ForbiddenException({
        error: {
          code: 'FORBIDDEN',
          message: 'Bạn không có quyền thực hiện hành động này.',
        },
      });
    }

    return true;
  }
}
