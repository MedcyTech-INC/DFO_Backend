import { Body, Controller, Delete, Get, HttpException, HttpStatus, Param, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { V2AuthGuard } from '../v2-auth.guard';
import { V2SupabaseService } from '../v2-supabase.service';
import { cleanNumber, cleanText, isUuid, resolveClinicScope } from '../v2-excel.helper';

@Controller('api/v2/treatments')
@UseGuards(V2AuthGuard)
export class V2TreatmentsController {
    constructor(private readonly supabaseService: V2SupabaseService) {}

    private validateNumericField(raw: any, label: string, min: number, max?: number, fallback = 0): number {
        if (raw === undefined || raw === null || raw === '') return fallback;
        const num = Number(raw);
        if (!Number.isFinite(num)) {
            throw new HttpException({ success: false, error: `${label} must be a valid number.` }, HttpStatus.BAD_REQUEST);
        }
        if (num < min) {
            throw new HttpException({ success: false, error: `${label} cannot be less than ${min}.` }, HttpStatus.BAD_REQUEST);
        }
        if (max !== undefined && num > max) {
            throw new HttpException({ success: false, error: `${label} cannot exceed ${max}.` }, HttpStatus.BAD_REQUEST);
        }
        return num;
    }

    @Get()
    async list(@Req() req: any, @Query('search') search?: string) {
        const supabase = this.supabaseService.getClient();
        const { organizationId } = await resolveClinicScope(supabase, req.v2User);
        if (!organizationId) return { success: true, data: [], total: 0 };

        let query = supabase
            .from('opdesk_org_service_catalog')
            .select('id, organization_id, item_kind, service_type, service_name, service_cost, max_discount_pct, tax_pct, is_billable, is_active, updated_at')
            .eq('organization_id', organizationId)
            .order('service_type', { ascending: true })
            .order('service_name', { ascending: true });

        if (search?.trim()) {
            const s = search.trim();
            query = query.or(`service_name.ilike.%${s}%,service_type.ilike.%${s}%`);
        }

        const { data, error } = await query;
        if (error) throw new HttpException({ success: false, error: error.message }, HttpStatus.BAD_REQUEST);
        return { success: true, data: data || [], total: (data || []).length };
    }

    @Post()
    async create(@Req() req: any, @Body() body: any) {
        const supabase = this.supabaseService.getClient();
        const { organizationId } = await resolveClinicScope(supabase, req.v2User);
        if (!organizationId) throw new HttpException({ success: false, error: 'Organization context missing' }, HttpStatus.BAD_REQUEST);

        const serviceName = cleanText(body?.service_name);
        if (!serviceName) throw new HttpException({ success: false, error: 'service_name is required' }, HttpStatus.BAD_REQUEST);

        const serviceCost = this.validateNumericField(body?.service_cost, 'Cost (INR)', 0, undefined, 0);
        const maxDiscountPct = this.validateNumericField(body?.max_discount_pct, 'Max Disc %', 0, 100, 15);
        const taxPct = this.validateNumericField(body?.tax_pct, 'Tax %', 0, 100, 0);

        const payload = {
            organization_id: organizationId,
            item_kind: cleanText(body?.item_kind) || 'service',
            service_type: cleanText(body?.service_type) || 'General',
            service_name: serviceName,
            service_cost: serviceCost,
            max_discount_pct: maxDiscountPct,
            tax_pct: taxPct,
            is_billable: body?.is_billable !== false,
            is_active: body?.is_active !== false,
            updated_at: new Date().toISOString(),
        };

        const { data, error } = await supabase.from('opdesk_org_service_catalog').insert([payload]).select().single();
        if (error) throw new HttpException({ success: false, error: error.message }, HttpStatus.BAD_REQUEST);
        return { success: true, data };
    }

    @Patch(':id')
    async update(@Param('id') id: string, @Body() body: any) {
        if (!isUuid(id)) throw new HttpException({ success: false, error: 'Invalid treatment id' }, HttpStatus.BAD_REQUEST);
        const supabase = this.supabaseService.getClient();
        const patch: Record<string, any> = { updated_at: new Date().toISOString() };

        if (body.item_kind !== undefined) patch.item_kind = cleanText(body.item_kind) || 'service';
        if (body.service_type !== undefined) patch.service_type = cleanText(body.service_type) || 'General';
        if (body.service_name !== undefined) patch.service_name = cleanText(body.service_name);
        if (body.service_cost !== undefined) patch.service_cost = this.validateNumericField(body.service_cost, 'Cost (INR)', 0, undefined, 0);
        if (body.max_discount_pct !== undefined) patch.max_discount_pct = this.validateNumericField(body.max_discount_pct, 'Max Disc %', 0, 100, 15);
        if (body.tax_pct !== undefined) patch.tax_pct = this.validateNumericField(body.tax_pct, 'Tax %', 0, 100, 0);
        if (body.is_billable !== undefined) patch.is_billable = Boolean(body.is_billable);
        if (body.is_active !== undefined) patch.is_active = Boolean(body.is_active);

        const { data, error } = await supabase.from('opdesk_org_service_catalog').update(patch).eq('id', id).select().single();
        if (error) throw new HttpException({ success: false, error: error.message }, HttpStatus.BAD_REQUEST);
        return { success: true, data };
    }

    @Delete(':id')
    async remove(@Param('id') id: string) {
        if (!isUuid(id)) throw new HttpException({ success: false, error: 'Invalid treatment id' }, HttpStatus.BAD_REQUEST);
        const supabase = this.supabaseService.getClient();
        const { error } = await supabase.from('opdesk_org_service_catalog').delete().eq('id', id);
        if (error) throw new HttpException({ success: false, error: error.message }, HttpStatus.BAD_REQUEST);
        return { success: true };
    }

    @Post('import')
    async importRows(@Req() req: any, @Body() body: { rows: any[]; overwrite?: boolean }) {
        const supabase = this.supabaseService.getClient();
        const { organizationId } = await resolveClinicScope(supabase, req.v2User);
        if (!organizationId) throw new HttpException({ success: false, error: 'Organization context missing' }, HttpStatus.BAD_REQUEST);

        const rows = Array.isArray(body?.rows) ? body.rows : [];
        const overwrite = Boolean(body?.overwrite);
        let inserted = 0;
        let updated = 0;
        let skipped = 0;
        const errors: Array<{ row: number; error: string }> = [];

        for (let i = 0; i < rows.length; i++) {
            const r = rows[i];
            try {
                const serviceName = cleanText(r?.service_name);
                if (!serviceName) {
                    skipped++;
                    continue;
                }
                const serviceType = cleanText(r?.service_type) || 'General';
                const payload = {
                    organization_id: organizationId,
                    item_kind: cleanText(r?.item_kind) || 'service',
                    service_type: serviceType,
                    service_name: serviceName,
                    service_cost: cleanNumber(r?.service_cost, 0),
                    max_discount_pct: Math.min(100, Math.max(0, cleanNumber(r?.max_discount_pct, 15))),
                    tax_pct: Math.max(0, cleanNumber(r?.tax_pct, 0)),
                    is_billable: r?.is_billable !== false && String(r?.is_billable).toLowerCase() !== 'false',
                    is_active: r?.is_active !== false && String(r?.is_active).toLowerCase() !== 'false',
                    updated_at: new Date().toISOString(),
                };

                let existingId: string | null = isUuid(r?.id) ? r.id : null;
                if (!existingId) {
                    const { data: found } = await supabase
                        .from('opdesk_org_service_catalog')
                        .select('id')
                        .eq('organization_id', organizationId)
                        .ilike('service_type', serviceType)
                        .ilike('service_name', serviceName)
                        .maybeSingle();
                    existingId = found?.id || null;
                }

                if (existingId) {
                    if (overwrite) {
                        const { error } = await supabase.from('opdesk_org_service_catalog').update(payload).eq('id', existingId);
                        if (error) throw error;
                        updated++;
                    } else {
                        skipped++;
                    }
                } else {
                    const { error } = await supabase.from('opdesk_org_service_catalog').insert([payload]);
                    if (error) throw error;
                    inserted++;
                }
            } catch (err: any) {
                errors.push({ row: i + 1, error: err?.message || 'Import error' });
            }
        }

        return { success: true, inserted, updated, skipped, errors };
    }
}
