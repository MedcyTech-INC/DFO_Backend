import { IsString, IsEmail, IsNotEmpty, IsIn, IsUUID, IsOptional, IsBoolean } from 'class-validator';

export class CreateClinicDto {
  @IsUUID()
  @IsOptional()
  request_id?: string;

  @IsUUID()
  @IsOptional()
  organization_id?: string;

  @IsString()
  @IsOptional()
  organization_name?: string;

  @IsString()
  @IsOptional()
  branch_code?: string;

  @IsBoolean()
  @IsOptional()
  make_org_admin?: boolean;

  @IsString()
  @IsNotEmpty()
  clinic_name: string;

  @IsString()
  @IsNotEmpty()
  owner_name: string;

  @IsEmail()
  @IsNotEmpty()
  owner_email: string;

  @IsString()
  @IsNotEmpty()
  @IsIn(['Doctor', 'CRO', 'Receptionist', 'Nurse', 'Admin'])
  owner_role: string;

  @IsString()
  @IsOptional()
  specialty?: string;
}
