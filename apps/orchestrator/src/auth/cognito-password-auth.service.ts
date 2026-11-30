import {
  BadRequestException,
  ConflictException,
  HttpException,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  CognitoIdentityProviderClient,
  InitiateAuthCommand,
  NotAuthorizedException,
  UserNotConfirmedException,
  TooManyRequestsException,
  UserNotFoundException,
} from '@aws-sdk/client-cognito-identity-provider';

export interface CognitoTokenResult {
  access_token: string;
  id_token: string;
  refresh_token: string;
  expires_in: number;
  token_type: string;
}

const ACCOUNT_LOCKED_STATUS = 423;

/**
 * Authenticates a user against Cognito using the USER_PASSWORD_AUTH flow.
 *
 * This service acts as a server-side proxy so that:
 *   - The browser never sees the Cognito app client secret (if any).
 *   - The branded ArgusAI login page (LoginForm) can be used instead of the
 *     Cognito Hosted UI, delivering a consistent UX between local and cloud.
 *
 * Security notes:
 *   - USER_PASSWORD_AUTH requires "Allow username-password auth" to be enabled
 *     on the Cognito App Client (Auth flows: USER_PASSWORD_AUTH).
 *   - Cognito enforces its own account lockout policy independently of the JWT
 *     policy (AUTH_POLICY) used in local mode.
 */
@Injectable()
export class CognitoPasswordAuthService {
  private readonly logger = new Logger(CognitoPasswordAuthService.name);
  private client: CognitoIdentityProviderClient | null = null;

  constructor(private readonly config: ConfigService) {}

  private getClient(): CognitoIdentityProviderClient {
    if (!this.client) {
      const region = this.resolveRegion();
      this.client = new CognitoIdentityProviderClient({ region });
    }
    return this.client;
  }

  async initiateAuth(
    username: string,
    password: string,
    clientId: string,
  ): Promise<CognitoTokenResult> {
    if (this.config.get<string>('AUTH_PROVIDER') !== 'cognito') {
      throw new ConflictException({
        error: {
          code: 'AUTH_PROVIDER_MISMATCH',
          message: 'Tính năng đăng nhập Cognito chỉ khả dụng khi AUTH_PROVIDER=cognito.',
        },
      });
    }

    // Validate that the requested clientId belongs to this deployment to prevent
    // the endpoint from being used as a proxy for arbitrary Cognito app clients.
    const allowedClientId = this.config.getOrThrow<string>('COGNITO_CLIENT_ID');
    const extraClientIds = (this.config.get<string>('COGNITO_EXTRA_CLIENT_IDS') ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const allowedIds = new Set([allowedClientId, ...extraClientIds]);

    if (!allowedIds.has(clientId)) {
      throw new BadRequestException({
        error: { code: 'INVALID_CLIENT_ID', message: 'App client không được phép.' },
      });
    }

    try {
      const command = new InitiateAuthCommand({
        AuthFlow: 'USER_PASSWORD_AUTH',
        ClientId: clientId,
        AuthParameters: {
          USERNAME: username.trim().toLowerCase(),
          PASSWORD: password,
        },
      });

      const response = await this.getClient().send(command);
      const result = response.AuthenticationResult;

      if (!result?.AccessToken) {
        // Cognito returned a challenge (MFA, NEW_PASSWORD_REQUIRED, etc.)
        // that USER_PASSWORD_AUTH cannot complete inline.
        this.logger.warn(
          { challengeName: response.ChallengeName },
          'Cognito returned an unexpected challenge for USER_PASSWORD_AUTH',
        );
        throw new ConflictException({
          error: {
            code: 'AUTH_CHALLENGE_REQUIRED',
            message: 'Tài khoản yêu cầu xác thực bổ sung. Vui lòng liên hệ quản trị viên.',
          },
        });
      }

      return {
        access_token: result.AccessToken,
        id_token: result.IdToken ?? '',
        refresh_token: result.RefreshToken ?? '',
        expires_in: result.ExpiresIn ?? 3600,
        token_type: result.TokenType ?? 'Bearer',
      };
    } catch (error: unknown) {
      if (error instanceof HttpException) throw error;
      this.handleCognitoError(error);
    }
  }

  private handleCognitoError(error: unknown): never {
    if (error instanceof NotAuthorizedException || error instanceof UserNotFoundException) {
      // UserNotFoundException is mapped to the same message as NotAuthorizedException
      // to avoid leaking whether an email exists in the user pool (security best practice).
      throw new UnauthorizedException({
        error: {
          code: 'INVALID_CREDENTIALS',
          message: 'Email hoặc mật khẩu không đúng.',
        },
      });
    }

    if (error instanceof UserNotConfirmedException) {
      throw new UnauthorizedException({
        error: {
          code: 'USER_NOT_CONFIRMED',
          message: 'Tài khoản chưa được xác nhận. Vui lòng liên hệ quản trị viên.',
        },
      });
    }

    if (error instanceof TooManyRequestsException) {
      throw new HttpException(
        {
          error: {
            code: 'ACCOUNT_LOCKED',
            message: 'Tài khoản tạm khóa do đăng nhập sai nhiều lần. Hãy thử lại sau.',
          },
        },
        ACCOUNT_LOCKED_STATUS,
      );
    }

    // Log unexpected errors without leaking internals to the client.
    const message = error instanceof Error ? error.message : String(error);
    this.logger.error({ err: message }, 'Unexpected Cognito InitiateAuth error');
    throw new UnauthorizedException({
      error: { code: 'INVALID_CREDENTIALS', message: 'Không thể xác thực. Hãy thử lại.' },
    });
  }

  private resolveRegion(): string {
    const userPoolId = this.config.get<string>('COGNITO_USER_POOL_ID') ?? '';
    const match = /^([a-z0-9-]+)_\w+$/.exec(userPoolId);
    if (!match?.[1]) {
      throw new Error('COGNITO_USER_POOL_ID không hợp lệ; không thể xác định region AWS.');
    }
    return match[1];
  }
}
