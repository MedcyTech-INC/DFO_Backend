import { Body, Controller, Delete, Get, HttpException, HttpStatus, Param, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { V2AuthGuard } from '../v2-auth.guard';
import { V2SupabaseService } from '../v2-supabase.service';
import { cleanDate, cleanNumber, cleanText, isUuid, resolveClinicScope } from '../v2-excel.helper';

@Controller('api/v2/patients')
@UseGuards(V2AuthGuard)
export class V2PatientsController {
    constructor(private readonly supabaseService: V2SupabaseService) {}

    @Get()
    async list(
        @Req() req: any,
        @Query('limit') limitStr = '500',
        @Query('search') search?: string,
    ) {
        const supabase = this.supabaseService.getClient();
        const { clinicIds } = await resolveClinicScope(supabase, req.v2User);
        if (clinicIds.length === 0) return { success: true, data: [], total: 0 };

        const limit = Math.min(2000, Math.max(1, Number(limitStr) || 500));
        let query = supabase
            .from('opdesk_sakhi_clinic_patients')
            .select('id, clinic_id, uhid, name, mobile, age, dob, gender, aadhar, email, area, referral_doctor, created_at')
            .in('clinic_id', clinicIds)
            .order('created_at', { ascending: false })
            .limit(limit);

        if (search?.trim()) {
            const s = search.trim();
            query = query.or(`name.ilike.%${s}%,uhid.ilike.%${s}%,mobile.ilike.%${s}%`);
        }

        const { data, error } = await query;
        if (error) throw new HttpException({ success: false, error: error.message }, HttpStatus.BAD_REQUEST);
        return { success: true, data: data || [], total: (data || []).length };
    }

    private async generateAtomicUhid(supabase: any, clinicId: string, regDate?: string | null): Promise<string> {
        const { data, error } = await supabase.rpc('next_branch_patient_uhid', {
            p_clinic_id: clinicId,
            p_reg_date: regDate || new Date().toISOString().slice(0, 10),
        });
        if (error || !data) {
            return `PAT-${Date.now().toString().slice(-6)}`;
        }
        return String(data);
    }

    @Post()
    async create(@Req() req: any, @Body() body: any) {
        const supabase = this.supabaseService.getClient();
        const { clinicId } = await resolveClinicScope(supabase, req.v2User);
        const targetClinicId = isUuid(body?.clinic_id) ? body.clinic_id : clinicId;
        if (!targetClinicId) throw new HttpException({ success: false, error: 'Clinic context missing' }, HttpStatus.BAD_REQUEST);

        const name = cleanText(body?.name) || 'Unnamed Patient';
        const uhid = cleanText(body?.uhid) || (await this.generateAtomicUhid(supabase, targetClinicId, cleanDate(body?.created_at)));

        const payload = {
            clinic_id: targetClinicId,
            uhid,
            name,
            mobile: cleanText(body?.mobile) || '',
            age: body?.age !== undefined && body?.age !== '' ? cleanNumber(body.age, 0) : null,
            dob: cleanDate(body?.dob),
            gender: cleanText(body?.gender),
            aadhar: cleanText(body?.aadhar),
            email: cleanText(body?.email),
            area: cleanText(body?.area),
            referral_doctor: cleanText(body?.referral_doctor),
        };

        const { data, error } = await supabase.from('opdesk_sakhi_clinic_patients').insert([payload]).select().single();
        if (error) throw new HttpException({ success: false, error: error.message }, HttpStatus.BAD_REQUEST);
        return { success: true, data };
    }

    @Patch(':id')
    async update(@Param('id') id: string, @Body() body: any) {
        if (!isUuid(id)) throw new HttpException({ success: false, error: 'Invalid patient id' }, HttpStatus.BAD_REQUEST);
        const supabase = this.supabaseService.getClient();
        const patch: Record<string, any> = {};

        if (body.name !== undefined) patch.name = cleanText(body.name) || 'Unnamed Patient';
        if (body.uhid !== undefined) patch.uhid = cleanText(body.uhid);
        if (body.mobile !== undefined) patch.mobile = cleanText(body.mobile) || '';
        if (body.age !== undefined) patch.age = body.age === '' || body.age === null ? null : cleanNumber(body.age, 0);
        if (body.dob !== undefined) patch.dob = cleanDate(body.dob);
        if (body.gender !== undefined) patch.gender = cleanText(body.gender);
        if (body.aadhar !== undefined) patch.aadhar = cleanText(body.aadhar);
        if (body.email !== undefined) patch.email = cleanText(body.email);
        if (body.area !== undefined) patch.area = cleanText(body.area);
        if (body.referral_doctor !== undefined) patch.referral_doctor = cleanText(body.referral_doctor);

        const { data, error } = await supabase.from('opdesk_sakhi_clinic_patients').update(patch).eq('id', id).select().single();
        if (error) throw new HttpException({ success: false, error: error.message }, HttpStatus.BAD_REQUEST);
        return { success: true, data };
    }

    @Delete(':id')
    async remove(@Param('id') id: string) {
        if (!isUuid(id)) throw new HttpException({ success: false, error: 'Invalid patient id' }, HttpStatus.BAD_REQUEST);
        const supabase = this.supabaseService.getClient();
        const { error } = await supabase.from('opdesk_sakhi_clinic_patients').delete().eq('id', id);
        if (error) throw new HttpException({ success: false, error: error.message }, HttpStatus.BAD_REQUEST);
        return { success: true };
    }

    @Post('import')
    async importRows(@Req() req: any, @Body() body: { rows: any[]; overwrite?: boolean }) {
        const supabase = this.supabaseService.getClient();
        const { clinicId } = await resolveClinicScope(supabase, req.v2User);
        if (!clinicId) throw new HttpException({ success: false, error: 'Clinic context missing' }, HttpStatus.BAD_REQUEST);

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
                const targetClinicId = isUuid(r?.clinic_id) ? r.clinic_id : clinicId;
                const providedUhid = cleanText(r?.uhid);

                let existingId: string | null = isUuid(r?.id) ? r.id : null;
                if (!existingId && providedUhid) {
                    const { data: found } = await supabase
                        .from('opdesk_sakhi_clinic_patients')
                        .select('id')
                        .eq('clinic_id', targetClinicId)
                        .eq('uhid', providedUhid)
                        .maybeSingle();
                    existingId = found?.id || null;
                }

                const payload: Record<string, any> = {
                    clinic_id: targetClinicId,
                    name,
                    mobile: cleanText(r?.mobile) || '',
                    age: r?.age !== undefined && r?.age !== '' ? cleanNumber(r.age, 0) : null,
                    dob: cleanDate(r?.dob),
                    gender: cleanText(r?.gender),
                    aadhar: cleanText(r?.aadhar),
                    email: cleanText(r?.email),
                    area: cleanText(r?.area),
                    referral_doctor: cleanText(r?.referral_doctor),
                };

                if (existingId) {
                    if (overwrite) {
                        if (providedUhid) payload.uhid = providedUhid;
                        const { error } = await supabase.from('opdesk_sakhi_clinic_patients').update(payload).eq('id', existingId);
                        if (error) throw error;
                        updated++;
                    } else {
                        skipped++;
                    }
                } else {
                    payload.uhid = providedUhid || (await this.generateAtomicUhid(supabase, targetClinicId, cleanDate(r?.created_at)));
                    const { error } = await supabase.from('opdesk_sakhi_clinic_patients').insert([payload]);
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
