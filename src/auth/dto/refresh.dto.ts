import { IsIn, IsOptional, IsString, MinLength } from 'class-validator';

export class RefreshDto {
  @IsString()
  @MinLength(1)
  refresh_token!: string;

  @IsOptional()
  @IsIn(['mobile', 'web', 'admin', 'superadmin'])
  portal?: 'mobile' | 'web' | 'admin' | 'superadmin';
}
