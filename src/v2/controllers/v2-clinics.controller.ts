import { Body, Controller, Delete, Get, HttpException, HttpStatus, Param, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { V2AuthGuard } from '../v2-auth.guard';
import { V2SupabaseService } from '../v2-supabase.service';
import { cleanText, isUuid, resolveClinicScope } from '../v2-excel.helper';

@Controller('api/v2/clinics')
@UseGuards(V2AuthGuard)
export class V2ClinicsController {
    constructor(private readonly supabaseService: V2SupabaseService) {}

    @Get()
    async list(@Req() req: any, @Query('search') search?: string) {
        const supabase = this.supabaseService.getClient();
        const { organizationId, clinicIds } = await resolveClinicScope(supabase, req.v2User);

        let query = supabase
            .from('opdesk_clinics')
            .select('id, name, branch_code, address, contact_phone, contact_email, is_active, organization_id, created_at')
            .order('name', { ascending: true });

        if (organizationId) {
            query = query.eq('organization_id', organizationId);
        } else if (clinicIds.length > 0) {
            query = query.in('id', clinicIds);
        }

        if (search?.trim()) {
            const s = search.trim();
            query = query.or(`name.ilike.%${s}%,branch_code.ilike.%${s}%`);
        }

        const { data, error } = await query;
        if (error) throw new HttpException({ success: false, error: error.message }, HttpStatus.BAD_REQUEST);
        return { success: true, data: data || [], total: (data || []).length };
    }

    @Post()
    async create(@Req() req: any, @Body() body: any) {
        const supabase = this.supabaseService.getClient();
        const { organizationId } = await resolveClinicScope(supabase, req.v2User);
        const name = cleanText(body?.name);
        if (!name) throw new HttpException({ success: false, error: 'Clinic name is required' }, HttpStatus.BAD_REQUEST);

        const payload = {
            name,
            branch_code: cleanText(body?.branch_code)?.toUpperCase() || null,
            address: cleanText(body?.address),
            contact_phone: cleanText(body?.contact_phone),
            contact_email: cleanText(body?.contact_email),
            is_active: body?.is_active !== false,
            organization_id: organizationId,
        };

        const { data, error } = await supabase.from('opdesk_clinics').insert([payload]).select().single();
        if (error) throw new HttpException({ success: false, error: error.message }, HttpStatus.BAD_REQUEST);
        return { success: true, data };
    }

    @Patch(':id')
    async update(@Req() req: any, @Param('id') id: string, @Body() body: any) {
        if (!isUuid(id)) throw new HttpException({ success: false, error: 'Invalid clinic id' }, HttpStatus.BAD_REQUEST);
        const supabase = this.supabaseService.getClient();
        const patch: Record<string, any> = {};
        if (body.name !== undefined) patch.name = cleanText(body.name);
        if (body.branch_code !== undefined) patch.branch_code = cleanText(body.branch_code)?.toUpperCase() || null;
        if (body.address !== undefined) patch.address = cleanText(body.address);
        if (body.contact_phone !== undefined) patch.contact_phone = cleanText(body.contact_phone);
        if (body.contact_email !== undefined) patch.contact_email = cleanText(body.contact_email);
        if (body.is_active !== undefined) patch.is_active = Boolean(body.is_active);

        const { data, error } = await supabase.from('opdesk_clinics').update(patch).eq('id', id).select().single();
        if (error) throw new HttpException({ success: false, error: error.message }, HttpStatus.BAD_REQUEST);
        return { success: true, data };
    }

    @Delete(':id')
    async remove(@Param('id') id: string) {
        if (!isUuid(id)) throw new HttpException({ success: false, error: 'Invalid clinic id' }, HttpStatus.BAD_REQUEST);
        const supabase = this.supabaseService.getClient();
        const { error } = await supabase.from('opdesk_clinics').update({ is_active: false }).eq('id', id);
        if (error) throw new HttpException({ success: false, error: error.message }, HttpStatus.BAD_REQUEST);
        return { success: true };
    }

    @Post('import')
    async importRows(@Req() req: any, @Body() body: { rows: any[]; overwrite?: boolean }) {
        const supabase = this.supabaseService.getClient();
        const { organizationId } = await resolveClinicScope(supabase, req.v2User);
        const rows = Array.isArray(body?.rows) ? body.rows : [];
        const overwrite = Boolean(body?.overwrite);

        let inserted = 0;
        let updated = 0;
        let skipped = 0;
        const errors: Array<{ row: number; error: string }> = [];

        for (let i = 0; i < rows.length; i++) {
            const r = rows[i];
            try {
                const name = cleanText(r?.name);
                if (!name) {
                    skipped++;
                    continue;
                }
                const branchCode = cleanText(r?.branch_code)?.toUpperCase() || null;
                const payload = {
                    name,
                    branch_code: branchCode,
                    address: cleanText(r?.address),
                    contact_phone: cleanText(r?.contact_phone),
                    contact_email: cleanText(r?.contact_email),
                    is_active: r?.is_active !== false && String(r?.is_active).toLowerCase() !== 'false',
                    organization_id: organizationId,
                };

                if (isUuid(r?.id)) {
                    if (overwrite) {
                        const { error } = await supabase.from('opdesk_clinics').update(payload).eq('id', r.id);
                        if (error) throw error;
                        updated++;
                    } else {
                        skipped++;
                    }
                    continue;
                }

                const { error } = await supabase.from('opdesk_clinics').insert([payload]);
                if (error) throw error;
                inserted++;
            } catch (err: any) {
                errors.push({ row: i + 1, error: err?.message || 'Import error' });
            }
        }

        return { success: true, inserted, updated, skipped, errors };
    }
}
