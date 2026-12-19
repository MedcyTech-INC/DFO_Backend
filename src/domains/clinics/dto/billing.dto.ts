import { IsArray, IsBoolean, IsEnum, IsIn, IsNumber, IsOptional, IsString, Max, Min, ValidateNested } from 'class-validator';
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
    @Max(15)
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

export class UpsertServiceCatalogItemDto {
    @IsOptional()
    @IsString()
    id?: string;

    @IsString()
    @IsIn(['PACKAGE', 'TREATMENT', 'ADDON'])
    item_kind: 'PACKAGE' | 'TREATMENT' | 'ADDON';

    @IsString()
    service_type: string;

    @IsString()
    service_name: string;

    @IsNumber()
    @Min(0)
    service_cost: number;

    @IsOptional()
    @IsNumber()
    @Min(0)
    @Max(15)
    max_discount_pct?: number;

    @IsOptional()
    @IsNumber()
    @Min(0)
    tax_pct?: number;

    @IsOptional()
    @IsBoolean()
    is_billable?: boolean;

    @IsOptional()
    @IsBoolean()
    is_active?: boolean;
}

export class BulkUpsertServiceCatalogDto {
    @IsArray()
    @ValidateNested({ each: true })
    @Type(() => UpsertServiceCatalogItemDto)
    items: UpsertServiceCatalogItemDto[];
}
