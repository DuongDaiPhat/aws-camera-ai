import {
  BadRequestException,
  ConflictException,
  HttpException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  CognitoIdentityProviderClient,
  NotAuthorizedException,
  TooManyRequestsException,
  UserNotConfirmedException,
  UserNotFoundException,
} from '@aws-sdk/client-cognito-identity-provider';
import { CognitoPasswordAuthService } from '../../../src/auth/cognito-password-auth.service';

const mockSend = jest.fn();

jest.mock('@aws-sdk/client-cognito-identity-provider', () => {
  const actual = jest.requireActual('@aws-sdk/client-cognito-identity-provider');
  return {
    ...actual,
    CognitoIdentityProviderClient: jest.fn().mockImplementation(() => ({
      send: mockSend,
    })),
  };
});

function createConfig(overrides: Record<string, string | undefined> = {}): ConfigService {
  const values: Record<string, string | undefined> = {
    AUTH_PROVIDER: 'cognito',
    COGNITO_CLIENT_ID: 'primary-client-id',
    COGNITO_EXTRA_CLIENT_IDS: 'extra-client-1, extra-client-2',
    COGNITO_USER_POOL_ID: 'ap-southeast-1_TestPool',
    ...overrides,
  };
  return {
    get: jest.fn((key: string) => values[key]),
    getOrThrow: jest.fn((key: string) => {
      const value = values[key];
      if (!value) throw new Error(`Missing config: ${key}`);
      return value;
    }),
  } as unknown as ConfigService;
}

describe('CognitoPasswordAuthService', () => {
  beforeEach(() => {
    mockSend.mockReset();
    jest.mocked(CognitoIdentityProviderClient).mockClear();
  });

  it('throws ConflictException when AUTH_PROVIDER is not cognito', async () => {
    const service = new CognitoPasswordAuthService(createConfig({ AUTH_PROVIDER: 'jwt' }));

    await expect(
      service.initiateAuth('admin@camerai.local', 'Password@123', 'primary-client-id'),
    ).rejects.toThrow(ConflictException);
  });

  it('throws BadRequestException when clientId is not in allowlist', async () => {
    const service = new CognitoPasswordAuthService(createConfig());

    await expect(
      service.initiateAuth('admin@camerai.local', 'Password@123', 'unknown-client'),
    ).rejects.toThrow(BadRequestException);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('authenticates against Cognito with trimmed lowercased username and returns tokens', async () => {
    mockSend.mockResolvedValueOnce({
      AuthenticationResult: {
        AccessToken: 'acc-1',
        IdToken: 'id-1',
        RefreshToken: 'ref-1',
        ExpiresIn: 1800,
        TokenType: 'Bearer',
      },
    });
    const service = new CognitoPasswordAuthService(createConfig());

    const result = await service.initiateAuth(
      '  Admin@CamerAI.Local ',
      'Password@123',
      'extra-client-1',
    );

    expect(result).toEqual({
      access_token: 'acc-1',
      id_token: 'id-1',
      refresh_token: 'ref-1',
      expires_in: 1800,
      token_type: 'Bearer',
    });
    expect(mockSend).toHaveBeenCalledTimes(1);
    const command = mockSend.mock.calls[0][0] as {
      input: { AuthFlow: string; ClientId: string; AuthParameters: Record<string, string> };
    };
    expect(command.input).toEqual({
      AuthFlow: 'USER_PASSWORD_AUTH',
      ClientId: 'extra-client-1',
      AuthParameters: {
        USERNAME: 'admin@camerai.local',
        PASSWORD: 'Password@123',
      },
    });
  });

  it('throws ConflictException when Cognito returns a challenge without AccessToken', async () => {
    mockSend.mockResolvedValueOnce({ ChallengeName: 'NEW_PASSWORD_REQUIRED' });
    const service = new CognitoPasswordAuthService(createConfig());

    await expect(
      service.initiateAuth('admin@camerai.local', 'Password@123', 'primary-client-id'),
    ).rejects.toThrow(ConflictException);
  });

  it('normalizes optional Cognito response fields and reuses the same AWS client', async () => {
    mockSend.mockResolvedValue({ AuthenticationResult: { AccessToken: 'access-only' } });
    const service = new CognitoPasswordAuthService(createConfig());

    const first = await service.initiateAuth(
      'member@example.test',
      'test-password',
      'primary-client-id',
    );
    const second = await service.initiateAuth(
      'member2@example.test',
      'test-password',
      'primary-client-id',
    );

    expect(first).toEqual({
      access_token: 'access-only',
      id_token: '',
      refresh_token: '',
      expires_in: 3600,
      token_type: 'Bearer',
    });
    expect(second).toEqual(first);
    expect(mockSend).toHaveBeenCalledTimes(2);
    expect(CognitoIdentityProviderClient).toHaveBeenCalledTimes(1);
  });

  it('handles a non-Error provider failure without exposing its payload', async () => {
    mockSend.mockRejectedValueOnce('upstream debugging details');
    const service = new CognitoPasswordAuthService(createConfig());

    await expect(
      service.initiateAuth('member@example.test', 'test-password', 'primary-client-id'),
    ).rejects.toMatchObject({ status: 401, response: { error: { code: 'INVALID_CREDENTIALS' } } });
  });

  it('maps NotAuthorizedException and UserNotFoundException to UnauthorizedException', async () => {
    const service = new CognitoPasswordAuthService(createConfig());

    mockSend.mockRejectedValueOnce(
      new NotAuthorizedException({ message: 'Incorrect username or password', $metadata: {} }),
    );
    await expect(
      service.initiateAuth('admin@camerai.local', 'WrongPass@123', 'primary-client-id'),
    ).rejects.toThrow(UnauthorizedException);

    mockSend.mockRejectedValueOnce(
      new UserNotFoundException({ message: 'User does not exist', $metadata: {} }),
    );
    await expect(
      service.initiateAuth('missing@camerai.local', 'Password@123', 'primary-client-id'),
    ).rejects.toThrow(UnauthorizedException);
  });

  it('maps UserNotConfirmedException to UnauthorizedException', async () => {
    const service = new CognitoPasswordAuthService(createConfig());
    mockSend.mockRejectedValueOnce(
      new UserNotConfirmedException({ message: 'User is not confirmed', $metadata: {} }),
    );

    await expect(
      service.initiateAuth('admin@camerai.local', 'Password@123', 'primary-client-id'),
    ).rejects.toThrow(UnauthorizedException);
  });

  it('maps TooManyRequestsException to 423 Locked', async () => {
    const service = new CognitoPasswordAuthService(createConfig());
    mockSend.mockRejectedValueOnce(
      new TooManyRequestsException({ message: 'Too many requests', $metadata: {} }),
    );

    let caught: unknown;
    try {
      await service.initiateAuth('admin@camerai.local', 'Password@123', 'primary-client-id');
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(HttpException);
    expect((caught as HttpException).getStatus()).toBe(423);
  });

  it('maps unexpected errors to UnauthorizedException without leaking internals', async () => {
    const service = new CognitoPasswordAuthService(createConfig());
    mockSend.mockRejectedValueOnce(new Error('network timeout'));

    await expect(
      service.initiateAuth('admin@camerai.local', 'Password@123', 'primary-client-id'),
    ).rejects.toThrow(UnauthorizedException);
  });

  it('throws UnauthorizedException when COGNITO_USER_POOL_ID is invalid', async () => {
    const service = new CognitoPasswordAuthService(
      createConfig({
        COGNITO_USER_POOL_ID: 'invalid-pool-id',
        COGNITO_EXTRA_CLIENT_IDS: undefined,
      }),
    );

    await expect(
      service.initiateAuth('admin@camerai.local', 'Password@123', 'primary-client-id'),
    ).rejects.toThrow(UnauthorizedException);
  });
});
