import { Body, Controller, Delete, Get, HttpException, HttpStatus, Param, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { V2AuthGuard } from '../v2-auth.guard';
import { V2SupabaseService } from '../v2-supabase.service';
import { cleanDate, cleanText, isUuid, parsePagination, resolveClinicScope } from '../v2-excel.helper';

@Controller('api/v2/leads')
@UseGuards(V2AuthGuard)
export class V2LeadsController {
    constructor(private readonly supabaseService: V2SupabaseService) {}

    private normalizePhone10(raw: any): string {
        return String(raw || '').replace(/\D/g, '').slice(-10);
    }

    private normalizeAadhar(raw: any): string | null {
        const digits = String(raw || '').replace(/\D/g, '');
        return digits.length > 0 ? digits : null;
    }

    private async generateAtomicUhid(supabase: any, clinicId: string): Promise<string> {
        const { data, error } = await supabase.rpc('next_branch_patient_uhid', { p_clinic_id: clinicId });
        if (error || !data) {
            return `OP-${Date.now().toString().slice(-6)}`;
        }
        return String(data);
    }

    @Get()
    async list(
        @Req() req: any,
        @Query('page') pageStr = '1',
        @Query('limit') limitStr = '100',
        @Query('search') search?: string,
    ) {
        const supabase = this.supabaseService.getClient();
        const { clinicIds } = await resolveClinicScope(supabase, req.v2User);
        if (clinicIds.length === 0) return { success: true, data: [], total: 0, page: 1, limit: 100, totalPages: 1 };

        const { page, limit, from, to } = parsePagination(pageStr, limitStr, 100);
        let query = supabase
            .from('opdesk_sakhi_clinic_leads')
            .select('id, clinic_id, name, phone, age, gender, guardian_name, source, status, problem, notes, location, alternate_phone, extra_details, created_at', { count: 'exact' })
            .in('clinic_id', clinicIds)
            .order('created_at', { ascending: false });

        if (search?.trim()) {
            const s = search.trim();
            query = query.or(`name.ilike.%${s}%,phone.ilike.%${s}%,source.ilike.%${s}%,status.ilike.%${s}%`);
        }

        const { data, count, error } = await query.range(from, to);
        if (error) throw new HttpException({ success: false, error: error.message }, HttpStatus.BAD_REQUEST);

        const total = count ?? (data || []).length;
        return {
            success: true,
            data: data || [],
            total,
            page,
            limit,
            totalPages: Math.max(1, Math.ceil(total / limit)),
        };
    }

    @Post()
    async create(@Req() req: any, @Body() body: any) {
        const supabase = this.supabaseService.getClient();
        const { clinicId } = await resolveClinicScope(supabase, req.v2User);
        const targetClinicId = isUuid(body?.clinic_id) ? body.clinic_id : clinicId;
        if (!targetClinicId) throw new HttpException({ success: false, error: 'Clinic context missing' }, HttpStatus.BAD_REQUEST);

        const name = cleanText(body?.name);
        if (!name || name.replace(/[^a-zA-Z]/g, '').length < 2) {
            throw new HttpException({ success: false, error: 'Lead name is required' }, HttpStatus.BAD_REQUEST);
        }

        const phone = this.normalizePhone10(body?.phone);
        if (phone.length !== 10 || /^0+$/.test(phone)) {
            throw new HttpException({ success: false, error: 'Phone must be 10 valid digits' }, HttpStatus.BAD_REQUEST);
        }

        const ageVal = body?.age !== undefined && body?.age !== '' && body?.age !== null ? Number(body.age) : null;
        if (ageVal !== null && (!Number.isFinite(ageVal) || ageVal < 0 || ageVal > 120)) {
            throw new HttpException({ success: false, error: 'Age must be between 0 and 120' }, HttpStatus.BAD_REQUEST);
        }

        const payload = {
            clinic_id: targetClinicId,
            name,
            phone,
            age: ageVal !== null ? Math.round(ageVal) : null,
            gender: cleanText(body?.gender),
            guardian_name: cleanText(body?.guardian_name),
            source: cleanText(body?.source) || 'Walk-in',
            status: cleanText(body?.status) || 'New Inquiry',
            problem: cleanText(body?.problem),
        };

        const { data, error } = await supabase.from('opdesk_sakhi_clinic_leads').insert([payload]).select().single();
        if (error) throw new HttpException({ success: false, error: error.message }, HttpStatus.BAD_REQUEST);
        return { success: true, data };
    }

    @Patch(':id')
    async update(@Req() req: any, @Param('id') id: string, @Body() body: any) {
        if (!isUuid(id)) throw new HttpException({ success: false, error: 'Invalid lead id' }, HttpStatus.BAD_REQUEST);
        const supabase = this.supabaseService.getClient();
        const { clinicIds } = await resolveClinicScope(supabase, req.v2User);

        const patch: Record<string, any> = {};
        if (body.name !== undefined) {
            const name = cleanText(body.name);
            if (!name) throw new HttpException({ success: false, error: 'Lead name cannot be empty' }, HttpStatus.BAD_REQUEST);
            patch.name = name;
        }
        if (body.phone !== undefined) {
            const phone = this.normalizePhone10(body.phone);
            if (phone.length !== 10 || /^0+$/.test(phone)) {
                throw new HttpException({ success: false, error: 'Phone must be 10 valid digits' }, HttpStatus.BAD_REQUEST);
            }
            patch.phone = phone;
        }
        if (body.age !== undefined) {
            if (body.age === '' || body.age === null) {
                patch.age = null;
            } else {
                const ageNum = Number(body.age);
                if (!Number.isFinite(ageNum) || ageNum < 0 || ageNum > 120) {
                    throw new HttpException({ success: false, error: 'Age must be between 0 and 120' }, HttpStatus.BAD_REQUEST);
                }
                patch.age = Math.round(ageNum);
            }
        }
        if (body.gender !== undefined) patch.gender = cleanText(body.gender);
        if (body.guardian_name !== undefined) patch.guardian_name = cleanText(body.guardian_name);
        if (body.source !== undefined) patch.source = cleanText(body.source);
        if (body.status !== undefined) patch.status = cleanText(body.status);
        if (body.problem !== undefined) patch.problem = cleanText(body.problem);
        if (body.notes !== undefined) patch.notes = cleanText(body.notes);
        if (body.location !== undefined) patch.location = cleanText(body.location);
        if (body.alternate_phone !== undefined) {
            const rawAlt = cleanText(body.alternate_phone);
            if (rawAlt) {
                const normAlt = this.normalizePhone10(rawAlt);
                if (normAlt.length !== 10 || /^0+$/.test(normAlt)) {
                    throw new HttpException({ success: false, error: 'Alternate Phone must be 10 valid digits' }, HttpStatus.BAD_REQUEST);
                }
                patch.alternate_phone = normAlt;
            } else {
                patch.alternate_phone = null;
            }
        }

        const extraInput = body.extra_details && typeof body.extra_details === 'object' ? body.extra_details : null;
        if (extraInput) {
            const { data: existingLead } = await supabase
                .from('opdesk_sakhi_clinic_leads')
                .select('extra_details')
                .in('clinic_id', clinicIds)
                .eq('id', id)
                .maybeSingle();
            const mergedExtra: Record<string, any> = {
                ...((existingLead?.extra_details && typeof existingLead.extra_details === 'object') ? existingLead.extra_details : {}),
            };

            if (extraInput.aadhar !== undefined) {
                const aadharDigits = this.normalizeAadhar(extraInput.aadhar);
                if (aadharDigits && (aadharDigits.length !== 12 || /^0+$/.test(aadharDigits))) {
                    throw new HttpException({ success: false, error: 'Aadhaar must be 12 valid digits' }, HttpStatus.BAD_REQUEST);
                }
                mergedExtra.aadhar = aadharDigits;
            }
            if (extraInput.email !== undefined) {
                const emailVal = cleanText(extraInput.email);
                if (emailVal && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailVal)) {
                    throw new HttpException({ success: false, error: 'Invalid email address format' }, HttpStatus.BAD_REQUEST);
                }
                mergedExtra.email = emailVal;
            }
            if (extraInput.emergency_contact_phone !== undefined) {
                const rawKin = cleanText(extraInput.emergency_contact_phone);
                if (rawKin) {
                    const normKin = this.normalizePhone10(rawKin);
                    if (normKin.length !== 10 || /^0+$/.test(normKin)) {
                        throw new HttpException({ success: false, error: 'Kin Contact must be 10 valid digits' }, HttpStatus.BAD_REQUEST);
                    }
                    mergedExtra.emergency_contact_phone = normKin;
                } else {
                    mergedExtra.emergency_contact_phone = null;
                }
            }
            if (extraInput.dob !== undefined) mergedExtra.dob = cleanDate(extraInput.dob);
            if (extraInput.blood_group !== undefined) mergedExtra.blood_group = cleanText(extraInput.blood_group);
            if (extraInput.marital_status !== undefined) mergedExtra.marital_status = cleanText(extraInput.marital_status);
            if (extraInput.street !== undefined) mergedExtra.street = cleanText(extraInput.street);
            if (extraInput.area !== undefined) mergedExtra.area = cleanText(extraInput.area);
            if (extraInput.reason_of_visit !== undefined) mergedExtra.reason_of_visit = cleanText(extraInput.reason_of_visit);

            patch.extra_details = mergedExtra;
        }

        const { data, error } = await supabase
            .from('opdesk_sakhi_clinic_leads')
            .update(patch)
            .in('clinic_id', clinicIds)
            .eq('id', id)
            .select()
            .single();
        if (error) throw new HttpException({ success: false, error: error.message }, HttpStatus.BAD_REQUEST);
        return { success: true, data };
    }

    @Delete(':id')
    async remove(@Req() req: any, @Param('id') id: string) {
        if (!isUuid(id)) throw new HttpException({ success: false, error: 'Invalid lead id' }, HttpStatus.BAD_REQUEST);
        const supabase = this.supabaseService.getClient();
        const { clinicIds } = await resolveClinicScope(supabase, req.v2User);
        const { error } = await supabase
            .from('opdesk_sakhi_clinic_leads')
            .delete()
            .in('clinic_id', clinicIds)
            .eq('id', id);
        if (error) throw new HttpException({ success: false, error: error.message }, HttpStatus.BAD_REQUEST);
        return { success: true };
    }

    @Post(':id/convert')
    async convertToPatient(@Req() req: any, @Param('id') id: string, @Body() body: any) {
        if (!isUuid(id)) throw new HttpException({ success: false, error: 'Invalid lead id' }, HttpStatus.BAD_REQUEST);
        const supabase = this.supabaseService.getClient();
        const { clinicIds } = await resolveClinicScope(supabase, req.v2User);

        const { data: lead, error: leadErr } = await supabase
            .from('opdesk_sakhi_clinic_leads')
            .select('*')
            .in('clinic_id', clinicIds)
            .eq('id', id)
            .maybeSingle();

        if (leadErr || !lead) throw new HttpException({ success: false, error: 'Lead not found' }, HttpStatus.NOT_FOUND);
        if (String(lead.status || '').toLowerCase() === 'converted') {
            throw new HttpException({ success: false, error: 'Lead is already converted' }, HttpStatus.BAD_REQUEST);
        }

        const savedExtra = (lead.extra_details && typeof lead.extra_details === 'object') ? lead.extra_details : {};

        const aadhar = this.normalizeAadhar(body?.aadhar ?? savedExtra.aadhar);
        if (!aadhar || aadhar.length !== 12 || /^0+$/.test(aadhar)) {
            throw new HttpException({ success: false, error: 'Aadhaar (12 valid digits) is required to convert lead to patient.' }, HttpStatus.BAD_REQUEST);
        }

        const mobile = this.normalizePhone10(body?.mobile || lead.phone);
        if (mobile.length !== 10 || /^0+$/.test(mobile)) {
            throw new HttpException({ success: false, error: 'Valid 10-digit mobile is required.' }, HttpStatus.BAD_REQUEST);
        }

        const { data: dupAadhar } = await supabase
            .from('opdesk_sakhi_clinic_patients')
            .select('id, name, uhid')
            .eq('clinic_id', lead.clinic_id)
            .eq('aadhar', aadhar)
            .maybeSingle();
        if (dupAadhar) {
            throw new HttpException(
                { success: false, error: `Aadhaar already registered to ${dupAadhar.name} (${dupAadhar.uhid})` },
                HttpStatus.CONFLICT,
            );
        }

        const uhid = await this.generateAtomicUhid(supabase, lead.clinic_id);
        const patientName = cleanText(body?.name) || lead.name;
        if (!patientName || patientName.replace(/[^a-zA-Z]/g, '').length < 3) {
            throw new HttpException({ success: false, error: 'Patient name must have at least 3 letters' }, HttpStatus.BAD_REQUEST);
        }

        const ageVal = body?.age !== undefined && body?.age !== '' && body?.age !== null ? Number(body.age) : lead.age;
        if (ageVal !== null && ageVal !== undefined && (!Number.isFinite(Number(ageVal)) || Number(ageVal) < 0 || Number(ageVal) > 120)) {
            throw new HttpException({ success: false, error: 'Age must be between 0 and 120' }, HttpStatus.BAD_REQUEST);
        }

        const emailVal = cleanText(body?.email ?? savedExtra.email);
        if (emailVal && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailVal)) {
            throw new HttpException({ success: false, error: 'Invalid email address format' }, HttpStatus.BAD_REQUEST);
        }

        const rawKinPhone = cleanText(body?.emergency_contact_phone ?? savedExtra.emergency_contact_phone);
        let kinPhoneVal: string | null = null;
        if (rawKinPhone) {
            const normKin = this.normalizePhone10(rawKinPhone);
            if (normKin.length !== 10 || /^0+$/.test(normKin)) {
                throw new HttpException({ success: false, error: 'Kin Contact must be 10 valid digits' }, HttpStatus.BAD_REQUEST);
            }
            kinPhoneVal = normKin;
        }

        const regBy = cleanText(req.v2User?.name) || cleanText(req.v2User?.email) || null;

        const { data: patient, error: patErr } = await supabase
            .from('opdesk_sakhi_clinic_patients')
            .insert([{
                clinic_id: lead.clinic_id,
                uhid,
                lead_id: lead.id,
                name: patientName,
                mobile,
                aadhar,
                age: ageVal !== null && ageVal !== undefined ? Math.round(Number(ageVal)) : null,
                dob: cleanDate(body?.dob ?? savedExtra.dob),
                gender: cleanText(body?.gender) || lead.gender,
                marital_status: cleanText(body?.marital_status ?? savedExtra.marital_status),
                blood_group: cleanText(body?.blood_group ?? savedExtra.blood_group),
                email: emailVal,
                street: cleanText(body?.street ?? savedExtra.street),
                area: cleanText(body?.area ?? savedExtra.area ?? lead.location),
                emergency_contact_name: cleanText(body?.emergency_contact_name) || lead.guardian_name,
                emergency_contact_phone: kinPhoneVal,
                extra_details: {
                    reg_by: regBy,
                    reason_of_visit: cleanText(body?.reason_of_visit ?? savedExtra.reason_of_visit) || cleanText(lead.problem) || 'Converted from Lead',
                },
            }])
            .select()
            .single();

        if (patErr) throw new HttpException({ success: false, error: patErr.message }, HttpStatus.BAD_REQUEST);

        await supabase
            .from('opdesk_sakhi_clinic_leads')
            .update({ status: 'Converted' })
            .eq('id', lead.id);

        return { success: true, data: { patient, lead_id: lead.id } };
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
                const phone = this.normalizePhone10(r?.phone);
                if (!name || phone.length !== 10 || /^0+$/.test(phone)) {
                    errors.push({ row: i + 1, error: 'Valid name and 10-digit phone required' });
                    continue;
                }
                const payload = {
                    clinic_id: isUuid(r?.clinic_id) ? r.clinic_id : clinicId,
                    name,
                    phone,
                    age: r?.age !== undefined && r?.age !== '' ? Number(r.age) : null,
                    gender: cleanText(r?.gender),
                    guardian_name: cleanText(r?.guardian_name),
                    source: cleanText(r?.source) || 'Excel Import',
                    status: cleanText(r?.status) || 'New Inquiry',
                    problem: cleanText(r?.problem),
                };

                if (isUuid(r?.id)) {
                    if (overwrite) {
                        const { error } = await supabase.from('opdesk_sakhi_clinic_leads').update(payload).eq('id', r.id);
                        if (error) throw error;
                        updated++;
                    } else {
                        skipped++;
                    }
                } else {
                    const { error } = await supabase.from('opdesk_sakhi_clinic_leads').insert([payload]);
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
