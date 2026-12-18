import { IsArray, IsEnum, IsNumber, IsOptional, IsString, Min, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';

export enum BillingPaymentStatus {
    UNPAID = 'unpaid',
    PARTIAL = 'partial',
    PAID = 'paid',
    VOID = 'void',
}

export enum BillingPaymentMode {
    CASH = 'cash',
    UPI = 'upi',
    CARD = 'card',
    INSURANCE = 'insurance',
    BANK_TRANSFER = 'bank_transfer',
}

export class BillingLedgerRowDto {
    @IsOptional()
    @IsString()
    id?: string;

    @IsOptional()
    @IsString()
    invoice_number?: string;

    @IsOptional()
    @IsString()
    patient_id?: string;

    @IsString()
    patient_name: string;

    @IsString()
    service_name: string;

    @IsOptional()
    @IsString()
    category?: string;

    @IsNumber()
    @Min(0)
    quantity: number;

    @IsNumber()
    @Min(0)
    unit_price: number;

    @IsOptional()
    @IsNumber()
    @Min(0)
    discount_pct?: number;

    @IsOptional()
    @IsNumber()
    @Min(0)
    tax_pct?: number;

    @IsOptional()
    @IsEnum(BillingPaymentStatus)
    status?: BillingPaymentStatus;

    @IsOptional()
    @IsEnum(BillingPaymentMode)
    payment_mode?: BillingPaymentMode;

    @IsOptional()
    @IsNumber()
    @Min(0)
    paid_amount?: number;

    @IsOptional()
    @IsString()
    notes?: string;
}

export class BatchUpsertBillingDto {
    @IsArray()
    @ValidateNested({ each: true })
    @Type(() => BillingLedgerRowDto)
    rows: BillingLedgerRowDto[];

    @IsOptional()
    @IsArray()
    @IsString({ each: true })
    deleted_ids?: string[];
}

export class BillingChatCommandDto {
    @IsString()
    command: string;

    @IsOptional()
    @IsArray()
    selected_row_ids?: string[];
}

export class RecordBillingPaymentDto {
    @IsString()
    invoice_id: string;

    @IsNumber()
    @Min(0.01)
    amount: number;

    @IsEnum(BillingPaymentMode)
    mode: BillingPaymentMode;

    @IsOptional()
    @IsString()
    reference_no?: string;
}
