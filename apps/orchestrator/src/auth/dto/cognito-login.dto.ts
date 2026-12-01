import { ApiProperty } from '@nestjs/swagger';
import { IsEmail, IsString, MaxLength, MinLength } from 'class-validator';

export class CognitoLoginDto {
  @ApiProperty({
    example: 'admin@camerai.local',
    description: 'Email người dùng đã được tạo trong Cognito User Pool',
  })
  @IsEmail({}, { message: 'Email không đúng định dạng.' })
  @MaxLength(254)
  username!: string;

  @ApiProperty({
    example: 'ArgusAI@2026!',
    description: 'Mật khẩu Cognito (ít nhất 8 ký tự)',
  })
  @IsString()
  @MinLength(8, { message: 'Mật khẩu phải có ít nhất 8 ký tự.' })
  @MaxLength(128)
  password!: string;

  @ApiProperty({
    example: 'b08jopi1u497mr711rfguu68b',
    description: 'Cognito App Client ID',
  })
  @IsString()
  @MinLength(1)
  @MaxLength(128)
  clientId!: string;
}
