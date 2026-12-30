import { Body, Controller, Delete, Get, HttpException, HttpStatus, Param, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { V2AuthGuard } from '../v2-auth.guard';
import { V2SupabaseService } from '../v2-supabase.service';
import { cleanDate, cleanNumber, cleanText, isUuid, parsePagination, resolveClinicScope } from '../v2-excel.helper';

type RowColor = 'green' | 'yellow' | 'red';

interface ClassifiedPatientRow {
    rowNumber: number;
    color: RowColor;
    reason: string;
    existingId?: string | null;
    existingUhid?: string | null;
    normalized: {
        id?: string | null;
        uhid?: string | null;
        name: string;
        mobile: string;
        age: number | null;
        dob: string | null;
        gender: string | null;
        aadhar: string | null;
        marital_status: string | null;
        blood_group: string | null;
        email: string | null;
        street: string | null;
        area: string | null;
        emergency_contact_name: string | null;
        emergency_contact_phone: string | null;
        referral_doctor: string | null;
        external_patient_id: string | null;
        treatment_doctor: string | null;
        referred_type: string | null;
        referred_details: string | null;
        reason_of_visit: string | null;
        reg_by: string | null;
        marketing_person: string | null;
        nationality: string | null;
        education: string | null;
        surrogate: string | null;
    };
}

@Controller('api/v2/patients')
@UseGuards(V2AuthGuard)
export class V2PatientsController {
    constructor(private readonly supabaseService: V2SupabaseService) {}

    private normalizePhone10(raw: any): string {
        const digits = String(raw || '').replace(/\D/g, '');
        if (digits.length === 12 && digits.startsWith('91')) return digits.slice(2);
        if (digits.length === 11 && digits.startsWith('0')) return digits.slice(1);
        return digits;
    }

    private normalizeAadhar(raw: any): string | null {
        const digits = String(raw || '').replace(/\D/g, '');
        return digits.length > 0 ? digits : null;
    }

    private hasValidNameLetters(name: string): boolean {
        const letters = name.replace(/[^a-zA-Z]/g, '');
        return letters.length >= 3;
    }

    private pickField(row: any, keys: string[]): any {
        if (!row || typeof row !== 'object') return undefined;
        for (const k of keys) {
            if (row[k] !== undefined && row[k] !== null && String(row[k]).trim() !== '') return row[k];
        }
        const lowerMap = new Map<string, any>();
        for (const [k, v] of Object.entries(row)) {
            lowerMap.set(k.trim().toLowerCase(), v);
        }
        for (const k of keys) {
            const val = lowerMap.get(k.toLowerCase());
            if (val !== undefined && val !== null && String(val).trim() !== '') return val;
        }
        return undefined;
    }

    private flattenPatientRow(row: any) {
        if (!row) return row;
        const ed = row.extra_details && typeof row.extra_details === 'object' ? row.extra_details : {};
        return {
            ...row,
            external_patient_id: ed.external_patient_id ?? null,
            treatment_doctor: ed.treatment_doctor ?? null,
            referred_type: ed.referred_type ?? null,
            referred_details: ed.referred_details ?? null,
            reason_of_visit: ed.reason_of_visit ?? null,
            reg_by: ed.reg_by ?? null,
            marketing_person: ed.marketing_person ?? null,
            nationality: ed.nationality ?? null,
            education: ed.education ?? null,
            surrogate: ed.surrogate ?? null,
        };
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
            .from('opdesk_sakhi_clinic_patients')
            .select('id, clinic_id, uhid, name, mobile, age, dob, gender, marital_status, blood_group, aadhar, email, street, area, emergency_contact_name, emergency_contact_phone, referral_doctor, extra_details, created_at', { count: 'exact' })
            .in('clinic_id', clinicIds)
            .order('created_at', { ascending: false });

        if (search?.trim()) {
            const s = search.trim();
            query = query.or(`name.ilike.%${s}%,uhid.ilike.%${s}%,mobile.ilike.%${s}%,aadhar.ilike.%${s}%`);
        }

        const { data, count, error } = await query.range(from, to);
        if (error) throw new HttpException({ success: false, error: error.message }, HttpStatus.BAD_REQUEST);
        const mapped = (data || []).map((r: any) => this.flattenPatientRow(r));
        const total = count ?? mapped.length;
        return {
            success: true,
            data: mapped,
            total,
            page,
            limit,
            totalPages: Math.max(1, Math.ceil(total / limit)),
        };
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

        const name = cleanText(body?.name) || '';
        if (!this.hasValidNameLetters(name)) {
            throw new HttpException({ success: false, error: 'Patient name must have at least 3 letters' }, HttpStatus.BAD_REQUEST);
        }

        const mobile = this.normalizePhone10(body?.mobile);
        if (mobile.length !== 10 || /^0+$/.test(mobile)) {
            throw new HttpException({ success: false, error: 'Mobile number must be 10 valid digits' }, HttpStatus.BAD_REQUEST);
        }

        const aadhar = this.normalizeAadhar(body?.aadhar);
        if (!aadhar || aadhar.length !== 12) {
            throw new HttpException({ success: false, error: 'Aadhaar (12 digits) is required for in-app patient creation' }, HttpStatus.BAD_REQUEST);
        }

        // Duplicate Aadhaar check
        if (aadhar) {
            const { data: dupAadhar } = await supabase
                .from('opdesk_sakhi_clinic_patients')
                .select('id, name, uhid')
                .eq('clinic_id', targetClinicId)
                .eq('aadhar', aadhar)
                .maybeSingle();
            if (dupAadhar) {
                throw new HttpException(
                    { success: false, error: `Aadhaar already registered to ${dupAadhar.name} (${dupAadhar.uhid})` },
                    HttpStatus.CONFLICT,
                );
            }
        }

        // Exact Name + Mobile duplicate check (allows same mobile with different name for family members)
        const { data: samePhoneRows } = await supabase
            .from('opdesk_sakhi_clinic_patients')
            .select('id, name, uhid, mobile')
            .eq('clinic_id', targetClinicId)
            .ilike('mobile', `%${mobile}%`);

        const exactMatch = (samePhoneRows || []).find(
            (p: any) => String(p.name || '').trim().toLowerCase() === name.toLowerCase(),
        );
        if (exactMatch) {
            throw new HttpException(
                { success: false, error: `Patient "${exactMatch.name}" with mobile ${mobile} already exists (${exactMatch.uhid})` },
                HttpStatus.CONFLICT,
            );
        }

        const ageVal = body?.age !== undefined && body?.age !== '' && body?.age !== null ? Number(body.age) : null;
        if (ageVal !== null && (!Number.isFinite(ageVal) || ageVal < 0 || ageVal > 120)) {
            throw new HttpException({ success: false, error: 'Age must be between 0 and 120' }, HttpStatus.BAD_REQUEST);
        }

        const emailVal = cleanText(body?.email);
        if (emailVal && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailVal)) {
            throw new HttpException({ success: false, error: 'Invalid email address format' }, HttpStatus.BAD_REQUEST);
        }

        const rawKinPhone = cleanText(body?.emergency_contact_phone);
        let kinPhoneVal: string | null = null;
        if (rawKinPhone) {
            const normKin = this.normalizePhone10(rawKinPhone);
            if (normKin.length !== 10 || /^0+$/.test(normKin)) {
                throw new HttpException({ success: false, error: 'Kin Contact must be 10 valid digits' }, HttpStatus.BAD_REQUEST);
            }
            kinPhoneVal = normKin;
        }

        const regByUser = cleanText(req.v2User?.name) || cleanText(req.v2User?.email) || cleanText(body?.reg_by);
        let resolvedLeadId = isUuid(body?.lead_id) ? body.lead_id : null;
        const leadAction = String(body?.lead_action || '').trim().toLowerCase();

        // Check for existing open lead matching mobile unless lead_id or lead_action is already provided
        let matchedLead: any = null;
        if (!resolvedLeadId) {
            const { data: openLeads } = await supabase
                .from('opdesk_sakhi_clinic_leads')
                .select('id, name, phone, status, source, problem')
                .eq('clinic_id', targetClinicId)
                .eq('phone', mobile)
                .not('status', 'in', '("Converted","Rejected")')
                .order('created_at', { ascending: false })
                .limit(1);

            matchedLead = openLeads?.[0] || null;
            if (matchedLead && leadAction !== 'convert' && leadAction !== 'reject') {
                throw new HttpException(
                    {
                        success: false,
                        requiresLeadDecision: true,
                        matchingLead: matchedLead,
                        error: `An open lead "${matchedLead.name}" (${matchedLead.phone}) already exists. Choose to convert or reject the lead.`,
                    },
                    HttpStatus.CONFLICT,
                );
            }
            if (matchedLead && leadAction === 'convert') {
                resolvedLeadId = matchedLead.id;
            }
        }

        const uhid = cleanText(body?.uhid) || (await this.generateAtomicUhid(supabase, targetClinicId, cleanDate(body?.created_at)));

        const payload = {
            clinic_id: targetClinicId,
            uhid,
            lead_id: resolvedLeadId,
            name,
            mobile,
            age: ageVal !== null ? Math.round(ageVal) : null,
            dob: cleanDate(body?.dob),
            gender: cleanText(body?.gender),
            marital_status: cleanText(body?.marital_status),
            blood_group: cleanText(body?.blood_group),
            aadhar,
            email: emailVal,
            street: cleanText(body?.street ?? body?.address),
            area: cleanText(body?.area),
            emergency_contact_name: cleanText(body?.emergency_contact_name),
            emergency_contact_phone: kinPhoneVal,
            referral_doctor: cleanText(body?.referral_doctor),
            extra_details: {
                external_patient_id: cleanText(body?.external_patient_id),
                treatment_doctor: cleanText(body?.treatment_doctor),
                referred_type: cleanText(body?.referred_type),
                referred_details: cleanText(body?.referred_details),
                reason_of_visit: cleanText(body?.reason_of_visit),
                reg_by: regByUser,
                marketing_person: cleanText(body?.marketing_person),
                nationality: cleanText(body?.nationality),
                education: cleanText(body?.education),
                surrogate: cleanText(body?.surrogate),
            },
        };

        const { data, error } = await supabase.from('opdesk_sakhi_clinic_patients').insert([payload]).select().single();
        if (error) throw new HttpException({ success: false, error: error.message }, HttpStatus.BAD_REQUEST);

        if (matchedLead && (leadAction === 'convert' || leadAction === 'reject')) {
            await supabase
                .from('opdesk_sakhi_clinic_leads')
                .update({ status: leadAction === 'convert' ? 'Converted' : 'Rejected' })
                .eq('id', matchedLead.id);
        } else if (resolvedLeadId) {
            await supabase
                .from('opdesk_sakhi_clinic_leads')
                .update({ status: 'Converted' })
                .eq('id', resolvedLeadId);
        }

        return { success: true, data: this.flattenPatientRow(data) };
    }

    @Patch(':id')
    async update(@Req() req: any, @Param('id') id: string, @Body() body: any) {
        if (!isUuid(id)) throw new HttpException({ success: false, error: 'Invalid patient id' }, HttpStatus.BAD_REQUEST);
        const supabase = this.supabaseService.getClient();
        const { clinicId } = await resolveClinicScope(supabase, req.v2User);

        const patch: Record<string, any> = {};

        if (body.name !== undefined) {
            const name = cleanText(body.name) || '';
            if (!this.hasValidNameLetters(name)) {
                throw new HttpException({ success: false, error: 'Patient name must have at least 3 letters' }, HttpStatus.BAD_REQUEST);
            }
            patch.name = name;
        }
        if (body.mobile !== undefined) {
            const mobile = this.normalizePhone10(body.mobile);
            if (mobile.length !== 10 || /^0+$/.test(mobile)) {
                throw new HttpException({ success: false, error: 'Mobile number must be 10 valid digits' }, HttpStatus.BAD_REQUEST);
            }
            patch.mobile = mobile;
        }
        if (body.aadhar !== undefined) {
            const aadhar = this.normalizeAadhar(body.aadhar);
            if (aadhar && aadhar.length !== 12) {
                throw new HttpException({ success: false, error: 'Aadhaar must be 12 digits' }, HttpStatus.BAD_REQUEST);
            }
            if (aadhar && clinicId) {
                const { data: dupAadhar } = await supabase
                    .from('opdesk_sakhi_clinic_patients')
                    .select('id, name, uhid')
                    .eq('clinic_id', clinicId)
                    .eq('aadhar', aadhar)
                    .neq('id', id)
                    .maybeSingle();
                if (dupAadhar) {
                    throw new HttpException(
                        { success: false, error: `Aadhaar already registered to ${dupAadhar.name} (${dupAadhar.uhid})` },
                        HttpStatus.CONFLICT,
                    );
                }
            }
            patch.aadhar = aadhar;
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
        if (body.dob !== undefined) patch.dob = cleanDate(body.dob);
        if (body.gender !== undefined) patch.gender = cleanText(body.gender);
        if (body.marital_status !== undefined) patch.marital_status = cleanText(body.marital_status);
        if (body.blood_group !== undefined) patch.blood_group = cleanText(body.blood_group);
        if (body.email !== undefined) {
            const emailVal = cleanText(body.email);
            if (emailVal && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailVal)) {
                throw new HttpException({ success: false, error: 'Invalid email address format' }, HttpStatus.BAD_REQUEST);
            }
            patch.email = emailVal;
        }
        if (body.street !== undefined || body.address !== undefined) patch.street = cleanText(body.street ?? body.address);
        if (body.area !== undefined) patch.area = cleanText(body.area);
        if (body.emergency_contact_name !== undefined) patch.emergency_contact_name = cleanText(body.emergency_contact_name);
        if (body.emergency_contact_phone !== undefined) {
            const rawKin = cleanText(body.emergency_contact_phone);
            if (!rawKin) {
                patch.emergency_contact_phone = null;
            } else {
                const normKin = this.normalizePhone10(rawKin);
                if (normKin.length !== 10 || /^0+$/.test(normKin)) {
                    throw new HttpException({ success: false, error: 'Kin Contact must be 10 valid digits' }, HttpStatus.BAD_REQUEST);
                }
                patch.emergency_contact_phone = normKin;
            }
        }
        if (body.referral_doctor !== undefined) patch.referral_doctor = cleanText(body.referral_doctor);

        const extraKeys = [
            'external_patient_id',
            'treatment_doctor',
            'referred_type',
            'referred_details',
            'reason_of_visit',
            'reg_by',
            'marketing_person',
            'nationality',
            'education',
            'surrogate',
        ];
        const hasExtraUpdate = extraKeys.some((k) => body[k] !== undefined);
        if (hasExtraUpdate) {
            const { data: curr } = await supabase
                .from('opdesk_sakhi_clinic_patients')
                .select('extra_details')
                .eq('id', id)
                .maybeSingle();
            const mergedExtra: Record<string, any> =
                curr?.extra_details && typeof curr.extra_details === 'object' ? { ...curr.extra_details } : {};
            for (const k of extraKeys) {
                if (body[k] !== undefined) mergedExtra[k] = cleanText(body[k]);
            }
            patch.extra_details = mergedExtra;
        }

        const { data, error } = await supabase.from('opdesk_sakhi_clinic_patients').update(patch).eq('id', id).select().single();
        if (error) throw new HttpException({ success: false, error: error.message }, HttpStatus.BAD_REQUEST);
        return { success: true, data: this.flattenPatientRow(data) };
    }

    @Delete(':id')
    async remove(@Param('id') id: string) {
        if (!isUuid(id)) throw new HttpException({ success: false, error: 'Invalid patient id' }, HttpStatus.BAD_REQUEST);
        const supabase = this.supabaseService.getClient();
        const { error } = await supabase.from('opdesk_sakhi_clinic_patients').delete().eq('id', id);
        if (error) throw new HttpException({ success: false, error: error.message }, HttpStatus.BAD_REQUEST);
        return { success: true };
    }

    private async classifyRows(supabase: any, clinicId: string, rows: any[]): Promise<ClassifiedPatientRow[]> {
        const { data: existingPatients } = await supabase
            .from('opdesk_sakhi_clinic_patients')
            .select('id, uhid, name, mobile, aadhar')
            .eq('clinic_id', clinicId)
            .limit(10000);

        const dbById = new Map<string, any>();
        const dbByUhid = new Map<string, any>();
        const dbByAadhar = new Map<string, any>();
        const dbByNamePhone = new Map<string, any>();

        for (const p of existingPatients || []) {
            dbById.set(p.id, p);
            if (p.uhid) dbByUhid.set(String(p.uhid).trim().toLowerCase(), p);
            if (p.aadhar) dbByAadhar.set(this.normalizeAadhar(p.aadhar) || '', p);
            const normPhone = this.normalizePhone10(p.mobile);
            const normName = String(p.name || '').trim().toLowerCase();
            if (normName && normPhone) {
                dbByNamePhone.set(`${normName}|${normPhone}`, p);
            }
        }

        const seenSheetUhid = new Set<string>();
        const seenSheetAadhar = new Set<string>();
        const seenSheetNamePhone = new Set<string>();
        const results: ClassifiedPatientRow[] = [];

        for (let i = 0; i < rows.length; i++) {
            const raw = rows[i];
            const idVal = cleanText(this.pickField(raw, ['id']));
            const uhidVal = cleanText(this.pickField(raw, ['uhid', 'UHID', 'PatientId', 'patient_id']));
            const nameVal = cleanText(this.pickField(raw, ['name', 'Full Name', 'Patient Name', 'fullname'])) || '';
            const mobileVal = this.normalizePhone10(this.pickField(raw, ['mobile', 'phone', 'Phone', 'Mobile', 'Mobile Number']));
            const aadharVal = this.normalizeAadhar(this.pickField(raw, ['aadhar', 'aadhaar', 'Aadhaar', 'Aadhar']));
            const ageRaw = this.pickField(raw, ['age', 'Age']);
            const dobVal = cleanDate(this.pickField(raw, ['dob', 'DOB', 'Date of Birth']));
            const genderVal = cleanText(this.pickField(raw, ['gender', 'sex', 'Gender', 'Sex']));
            const maritalVal = cleanText(this.pickField(raw, ['marital_status', 'Marital Status', 'maritalStatus']));
            const bloodVal = cleanText(this.pickField(raw, ['blood_group', 'Blood Group', 'bloodGroup']));
            const emailVal = cleanText(this.pickField(raw, ['email', 'Email']));
            const streetVal = cleanText(this.pickField(raw, ['street', 'Street', 'address', 'Address']));
            const areaVal = cleanText(this.pickField(raw, ['area', 'Area']));
            const kinNameVal = cleanText(this.pickField(raw, ['emergency_contact_name', 'Kin Name', 'kin_name']));
            const kinPhoneVal = cleanText(this.pickField(raw, ['emergency_contact_phone', 'Kin Contact', 'kin_contact']));
            const refVal = cleanText(this.pickField(raw, ['referral_doctor', 'Referral Doctor', 'referralDoctor']));
            const externalIdVal = cleanText(this.pickField(raw, ['external_patient_id', 'Proposed Patient ID', 'PatientId']));
            const treatDocVal = cleanText(this.pickField(raw, ['treatment_doctor', 'Treatment Doctor', 'treatmentDoctor']));
            const refTypeVal = cleanText(this.pickField(raw, ['referred_type', 'Referred Type', 'referredType']));
            const refDetailsVal = cleanText(this.pickField(raw, ['referred_details', 'Referred Details', 'referredDetails']));
            const reasonVal = cleanText(this.pickField(raw, ['reason_of_visit', 'Reason Of Visit', 'reasonOfVisit']));
            const regByVal = cleanText(this.pickField(raw, ['reg_by', 'Reg.By', 'regBy']));
            const mktVal = cleanText(this.pickField(raw, ['marketing_person', 'Marketing Person', 'marketingPerson']));
            const natVal = cleanText(this.pickField(raw, ['nationality', 'Nationality']));
            const eduVal = cleanText(this.pickField(raw, ['education', 'Education']));
            const surrVal = cleanText(this.pickField(raw, ['surrogate', 'Surrogate']));

            const normalized = {
                id: isUuid(idVal) ? idVal : null,
                uhid: uhidVal,
                name: nameVal,
                mobile: mobileVal,
                age: ageRaw !== undefined && ageRaw !== '' ? cleanNumber(ageRaw, 0) : null,
                dob: dobVal,
                gender: genderVal,
                marital_status: maritalVal,
                blood_group: bloodVal,
                aadhar: aadharVal,
                email: emailVal,
                street: streetVal,
                area: areaVal,
                emergency_contact_name: kinNameVal,
                emergency_contact_phone: kinPhoneVal,
                referral_doctor: refVal,
                external_patient_id: externalIdVal,
                treatment_doctor: treatDocVal,
                referred_type: refTypeVal,
                referred_details: refDetailsVal,
                reason_of_visit: reasonVal,
                reg_by: regByVal,
                marketing_person: mktVal,
                nationality: natVal,
                education: eduVal,
                surrogate: surrVal,
            };

            // RED checks (rejected)
            if (!this.hasValidNameLetters(nameVal)) {
                results.push({ rowNumber: i + 1, color: 'red', reason: 'Name missing or < 3 letters', normalized });
                continue;
            }
            if (mobileVal.length !== 10 || /^0+$/.test(mobileVal)) {
                results.push({ rowNumber: i + 1, color: 'red', reason: 'Mobile must be 10 non-zero digits', normalized });
                continue;
            }
            if (aadharVal && aadharVal.length !== 12) {
                results.push({ rowNumber: i + 1, color: 'red', reason: 'Aadhaar must be 12 digits', normalized });
                continue;
            }
            if (normalized.age !== null && (normalized.age < 0 || normalized.age > 120)) {
                results.push({ rowNumber: i + 1, color: 'red', reason: 'Age must be between 0 and 120', normalized });
                continue;
            }
            if (emailVal && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailVal)) {
                results.push({ rowNumber: i + 1, color: 'red', reason: 'Invalid email format', normalized });
                continue;
            }
            if (uhidVal) {
                const uk = uhidVal.toLowerCase();
                if (seenSheetUhid.has(uk)) {
                    results.push({ rowNumber: i + 1, color: 'red', reason: `Duplicate UHID "${uhidVal}" in Excel sheet`, normalized });
                    continue;
                }
                seenSheetUhid.add(uk);
            }
            if (aadharVal) {
                if (seenSheetAadhar.has(aadharVal)) {
                    results.push({ rowNumber: i + 1, color: 'red', reason: `Duplicate Aadhaar "${aadharVal}" in Excel sheet`, normalized });
                    continue;
                }
                seenSheetAadhar.add(aadharVal);
            }

            const namePhoneKey = `${nameVal.toLowerCase()}|${mobileVal}`;
            if (seenSheetNamePhone.has(namePhoneKey)) {
                results.push({ rowNumber: i + 1, color: 'yellow', reason: 'Duplicate Name + Phone in Excel sheet', normalized });
                continue;
            }
            seenSheetNamePhone.add(namePhoneKey);

            // YELLOW checks (DB match)
            const matched =
                (normalized.id && dbById.get(normalized.id)) ||
                (uhidVal && dbByUhid.get(uhidVal.toLowerCase())) ||
                (aadharVal && dbByAadhar.get(aadharVal)) ||
                dbByNamePhone.get(namePhoneKey) ||
                null;

            if (matched) {
                const matchReason =
                    aadharVal && dbByAadhar.get(aadharVal)?.id === matched.id
                        ? `Existing Aadhaar (${matched.uhid})`
                        : uhidVal && dbByUhid.get(uhidVal.toLowerCase())?.id === matched.id
                            ? `Existing UHID (${matched.uhid})`
                            : `Existing Name + Phone (${matched.uhid})`;
                results.push({
                    rowNumber: i + 1,
                    color: 'yellow',
                    reason: matchReason,
                    existingId: matched.id,
                    existingUhid: matched.uhid,
                    normalized,
                });
                continue;
            }

            // GREEN (ready to insert)
            results.push({
                rowNumber: i + 1,
                color: 'green',
                reason: 'Valid new patient',
                normalized,
            });
        }

        return results;
    }

    @Post('import-preview')
    async importPreview(@Req() req: any, @Body() body: { rows: any[] }) {
        const supabase = this.supabaseService.getClient();
        const { clinicId } = await resolveClinicScope(supabase, req.v2User);
        if (!clinicId) throw new HttpException({ success: false, error: 'Clinic context missing' }, HttpStatus.BAD_REQUEST);

        const rows = Array.isArray(body?.rows) ? body.rows : [];
        const classified = await this.classifyRows(supabase, clinicId, rows);
        const summary = {
            total: classified.length,
            green: classified.filter((r) => r.color === 'green').length,
            yellow: classified.filter((r) => r.color === 'yellow').length,
            red: classified.filter((r) => r.color === 'red').length,
        };

        return { success: true, summary, rows: classified };
    }

    @Post('import')
    async importRows(@Req() req: any, @Body() body: { rows: any[]; overwrite?: boolean }) {
        const supabase = this.supabaseService.getClient();
        const { clinicId } = await resolveClinicScope(supabase, req.v2User);
        if (!clinicId) throw new HttpException({ success: false, error: 'Clinic context missing' }, HttpStatus.BAD_REQUEST);

        const rows = Array.isArray(body?.rows) ? body.rows : [];
        const overwrite = Boolean(body?.overwrite);
        const classified = await this.classifyRows(supabase, clinicId, rows);

        let inserted = 0;
        let updated = 0;
        let skipped = 0;
        const errors: Array<{ row: number; error: string }> = [];

        for (const item of classified) {
            if (item.color === 'red') {
                errors.push({ row: item.rowNumber, error: item.reason });
                skipped++;
                continue;
            }

            try {
                const payload: Record<string, any> = {
                    clinic_id: clinicId,
                    name: item.normalized.name,
                    mobile: item.normalized.mobile,
                    age: item.normalized.age,
                    dob: item.normalized.dob,
                    gender: item.normalized.gender,
                    marital_status: item.normalized.marital_status,
                    blood_group: item.normalized.blood_group,
                    aadhar: item.normalized.aadhar,
                    email: item.normalized.email,
                    street: item.normalized.street,
                    area: item.normalized.area,
                    emergency_contact_name: item.normalized.emergency_contact_name,
                    emergency_contact_phone: item.normalized.emergency_contact_phone,
                    referral_doctor: item.normalized.referral_doctor,
                    extra_details: {
                        external_patient_id: item.normalized.external_patient_id,
                        treatment_doctor: item.normalized.treatment_doctor,
                        referred_type: item.normalized.referred_type,
                        referred_details: item.normalized.referred_details,
                        reason_of_visit: item.normalized.reason_of_visit,
                        reg_by: item.normalized.reg_by,
                        marketing_person: item.normalized.marketing_person,
                        nationality: item.normalized.nationality,
                        education: item.normalized.education,
                        surrogate: item.normalized.surrogate,
                    },
                };

                if (item.color === 'yellow') {
                    if (overwrite && item.existingId) {
                        const { error } = await supabase
                            .from('opdesk_sakhi_clinic_patients')
                            .update(payload)
                            .eq('id', item.existingId);
                        if (error) throw error;
                        updated++;
                    } else {
                        skipped++;
                    }
                    continue;
                }

                // Green row -> insert with atomic UHID if not provided
                payload.uhid = item.normalized.uhid || (await this.generateAtomicUhid(supabase, clinicId));
                const { error } = await supabase.from('opdesk_sakhi_clinic_patients').insert([payload]);
                if (error) throw error;
                inserted++;
            } catch (err: any) {
                errors.push({ row: item.rowNumber, error: err?.message || 'Import error' });
            }
        }

        return { success: true, inserted, updated, skipped, errors };
    }
}
