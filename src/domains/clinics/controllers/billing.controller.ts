import { Body, Controller, Get, HttpException, HttpStatus, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { ClinicsAuthGuard } from '../guards/clinics-auth.guard';
import { TenantContext } from '../../../infrastructure/context/tenant.context';
import { BillingService } from '../services/billing.service';
import {
    BatchUpsertBillingDto,
    BillingChatCommandDto,
    RecordBillingPaymentDto,
} from '../dto/billing.dto';

@ApiTags('Billing')
@ApiBearerAuth()
@UseGuards(ClinicsAuthGuard)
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

    @Get('ledger')
    @ApiOperation({ summary: 'Get Excel-style billing ledger rows' })
    async getLedger(@Query('status') status?: string, @Query('search') search?: string) {
        const clinicId = this.requireClinicId();
        return this.billingService.getLedger(clinicId, { status, search });
    }

    @Post('batch-upsert')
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
    @ApiOperation({ summary: 'Record a payment against a billing row' })
    async recordPayment(@Body() dto: RecordBillingPaymentDto) {
        const clinicId = this.requireClinicId();
        return this.billingService.recordPayment(clinicId, dto);
    }

    @Get('catalog')
    @ApiOperation({ summary: 'Get service catalog for billing cell autocomplete' })
    async getCatalog(@Query('search') search?: string) {
        const clinicId = this.requireClinicId();
        return this.billingService.getCatalog(clinicId, search);
    }
}
