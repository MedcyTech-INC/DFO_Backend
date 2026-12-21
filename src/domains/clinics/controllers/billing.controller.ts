import { Body, Controller, Delete, Get, HttpException, HttpStatus, Param, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { ClinicsAuthGuard } from '../guards/clinics-auth.guard';
import { PermissionsGuard } from '../guards/permissions.guard';
import { Permissions } from '../../../infrastructure/security/permissions.decorator';
import { TenantContext } from '../../../infrastructure/context/tenant.context';
import { BillingService } from '../services/billing.service';
import {
    BatchUpsertBillingDto,
    BillingChatCommandDto,
    BillingImportCommitDto,
    BillingImportPreviewDto,
    BulkUpsertServiceCatalogDto,
    RecordBillingPaymentDto,
    UpsertServiceCatalogItemDto,
} from '../dto/billing.dto';

@ApiTags('Billing')
@ApiBearerAuth()
@UseGuards(ClinicsAuthGuard, PermissionsGuard)
@Controller('api/v1/clinics/billing')
export class BillingController {
    constructor(private readonly billingService: BillingService) {}

    private requireClinicId(): string {
        const clinicId = TenantContext.getClinicId();
        if (!clinicId) {
            throw new HttpException({ success: false, error: 'Tenant context missing' }, HttpStatus.BAD_REQUEST);
        }
        return clinicId;
    }

    private requireOrgAdmin() {
        if (!TenantContext.isOrgAdmin()) {
            throw new HttpException({ success: false, error: 'Forbidden: Org Admin access required' }, HttpStatus.FORBIDDEN);
        }
    }

    @Get('ledger')
    @ApiOperation({ summary: 'Get Excel-style billing ledger rows' })
    async getLedger(
        @Query('status') status?: string,
        @Query('search') search?: string,
        @Query('scope') scope?: string,
        @Query('month') month?: string,
    ) {
        const clinicId = this.requireClinicId();
        return this.billingService.getLedger(clinicId, { status, search, scope, month });
    }

    @Post('import-preview')
    @ApiOperation({ summary: 'Dry-run preview for Org Admin bulk billing import (zero DB writes)' })
    async importPreview(@Body() dto: BillingImportPreviewDto) {
        const clinicId = this.requireClinicId();
        this.requireOrgAdmin();
        return this.billingService.importPreview(clinicId, dto);
    }

    @Post('import-commit')
    @ApiOperation({ summary: 'Commit Green/resolved billing rows (Org Admin only)' })
    async importCommit(@Body() dto: BillingImportCommitDto) {
        const clinicId = this.requireClinicId();
        this.requireOrgAdmin();
        return this.billingService.importCommit(clinicId, dto);
    }

    @Post('batch-upsert')
    @Permissions('can_manage_schedule')
    @ApiOperation({ summary: 'Batch upsert/delete billing ledger rows from grid' })
    async batchUpsert(@Body() dto: BatchUpsertBillingDto) {
        const clinicId = this.requireClinicId();
        return this.billingService.batchUpsert(clinicId, dto);
    }

    @Post('chat-command')
    @ApiOperation({ summary: 'Parse natural language billing command into grid mutations' })
    async parseChatCommand(@Body() dto: BillingChatCommandDto) {
        const clinicId = this.requireClinicId();
        return this.billingService.parseChatCommand(clinicId, dto);
    }

    @Post('payments')
    @Permissions('can_manage_schedule')
    @ApiOperation({ summary: 'Record a payment against a billing row' })
    async recordPayment(@Body() dto: RecordBillingPaymentDto) {
        const clinicId = this.requireClinicId();
        return this.billingService.recordPayment(clinicId, dto);
    }

    @Get('catalog')
    @ApiOperation({ summary: 'Get organization service catalog' })
    async getCatalog(
        @Query('item_kind') item_kind?: string,
        @Query('service_type') service_type?: string,
        @Query('search') search?: string,
    ) {
        const clinicId = this.requireClinicId();
        return this.billingService.getCatalog(clinicId, { item_kind, service_type, search });
    }

    @Post('catalog')
    @ApiOperation({ summary: 'Create or update an organization service catalog item (Org Admin)' })
    async upsertCatalogItem(@Body() dto: UpsertServiceCatalogItemDto) {
        this.requireClinicId();
        this.requireOrgAdmin();
        return this.billingService.upsertCatalogItem(dto);
    }

    @Post('catalog/bulk')
    @ApiOperation({ summary: 'Bulk import organization service catalog items (Org Admin)' })
    async bulkUpsertCatalog(@Body() dto: BulkUpsertServiceCatalogDto) {
        this.requireClinicId();
        this.requireOrgAdmin();
        return this.billingService.bulkUpsertCatalog(dto);
    }

    @Delete('catalog/:id')
    @ApiOperation({ summary: 'Deactivate an organization service catalog item (Org Admin)' })
    async deactivateCatalogItem(@Param('id') id: string) {
        this.requireClinicId();
        this.requireOrgAdmin();
        return this.billingService.deactivateCatalogItem(id);
    }
}
