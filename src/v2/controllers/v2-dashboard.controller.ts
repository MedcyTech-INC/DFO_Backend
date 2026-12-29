import { Controller, Get, Query, Req, UseGuards } from '@nestjs/common';
import { V2AuthGuard, V2UserContext } from '../v2-auth.guard';
import { V2SupabaseService } from '../v2-supabase.service';
import { cleanDate, isUuid, resolveClinicScope } from '../v2-excel.helper';

type DashboardRole = 'admin' | 'doctor' | 'nurse' | 'cashier' | 'front_desk';

function normalizeDashboardRole(user: V2UserContext): DashboardRole {
    const role = String(user?.role || '').trim().toLowerCase();
    if (user?.is_org_admin || user?.is_clinic_admin || role.includes('admin')) return 'admin';
    if (role.includes('doctor')) return 'doctor';
    if (role.includes('nurse')) return 'nurse';
    if (role.includes('cashier')) return 'cashier';
    return 'front_desk';
}

function round2(val: number): number {
    return Math.round(Number(val || 0) * 100) / 100;
}

@Controller('api/v2/dashboard')
@UseGuards(V2AuthGuard)
export class V2DashboardController {
    constructor(private readonly supabaseService: V2SupabaseService) {}

    @Get('summary')
    async summary(
        @Req() req: any,
        @Query('clinic_id') clinicIdParam?: string,
        @Query('month') monthParam?: string,
        @Query('from') fromParam?: string,
        @Query('to') toParam?: string,
    ) {
        const supabase = this.supabaseService.getClient();
        const v2User: V2UserContext = req.v2User;
        const role = normalizeDashboardRole(v2User);
        const { clinicIds } = await resolveClinicScope(supabase, v2User);

        const today = new Date().toISOString().slice(0, 10);
        const month = /^\d{4}-\d{2}$/.test(String(monthParam || '').trim())
            ? String(monthParam).trim()
            : today.slice(0, 7);

        const [yr, mo] = month.split('-').map(Number);
        const lastDay = new Date(yr, mo, 0).getDate();
        const from = cleanDate(fromParam) || `${month}-01`;
        const to = cleanDate(toParam) || `${month}-${String(lastDay).padStart(2, '0')}`;

        const scopedClinicIds =
            isUuid(clinicIdParam) && clinicIds.includes(clinicIdParam)
                ? [clinicIdParam]
                : clinicIds;

        if (scopedClinicIds.length === 0) {
            return {
                success: true,
                role,
                period: { today, month, from, to },
                clinics: [],
                kpis: {},
                slices: {},
            };
        }

        const { data: clinicsData } = await supabase
            .from('opdesk_clinics')
            .select('id, name, branch_code')
            .in('id', clinicIds)
            .order('name', { ascending: true });

        const clinics = clinicsData || [];

        // DOCTOR VIEW (strictly doctor_id = v2User.id)
        if (role === 'doctor') {
            const dow = new Date(`${today}T00:00:00`).getDay();
            const [{ data: visits }, { data: shifts }, { data: leaves }] = await Promise.all([
                supabase
                    .from('opdesk_sakhi_clinic_appointments')
                    .select('id, appointment_date, start_time, patient_name_snapshot, patient_phone_snapshot, type, status, visit_reason, token_number')
                    .in('clinic_id', scopedClinicIds)
                    .eq('doctor_id', v2User.id)
                    .gte('appointment_date', from)
                    .lte('appointment_date', to)
                    .order('appointment_date', { ascending: false })
                    .order('start_time', { ascending: true }),
                supabase
                    .from('opdesk_sakhi_clinic_doctor_schedules')
                    .select('id, session_name, start_time, end_time, room_number, slot_duration_minutes')
                    .in('clinic_id', scopedClinicIds)
                    .eq('doctor_id', v2User.id)
                    .eq('day_of_week', dow)
                    .eq('is_active', true)
                    .order('start_time', { ascending: true }),
                supabase
                    .from('opdesk_sakhi_clinic_doctor_leaves')
                    .select('leave_type, reason')
                    .eq('doctor_id', v2User.id)
                    .eq('leave_date', today),
            ]);

            const allVisits = visits || [];
            const todayVisits = allVisits.filter((v: any) => String(v.appointment_date).slice(0, 10) === today);
            const statusMap = new Map<string, number>();
            for (const v of todayVisits) {
                const st = String(v.status || 'Scheduled');
                statusMap.set(st, (statusMap.get(st) || 0) + 1);
            }

            return {
                success: true,
                role,
                period: { today, month, from, to },
                clinics,
                kpis: {
                    opVisitsToday: todayVisits.length,
                    completedToday: statusMap.get('Completed') || 0,
                    pendingToday:
                        (statusMap.get('Scheduled') || 0) +
                        (statusMap.get('Checked-In') || 0) +
                        (statusMap.get('In-Consultation') || 0),
                    opVisitsMtd: allVisits.length,
                },
                slices: {
                    todayVisitsByStatus: Array.from(statusMap.entries()).map(([status, count]) => ({ status, count })),
                    todayVisits: todayVisits.map((v: any) => ({
                        id: v.id,
                        time: String(v.start_time || '').slice(0, 5),
                        patient_name: v.patient_name_snapshot || '',
                        patient_phone: v.patient_phone_snapshot || '',
                        type: v.type || 'Consultation',
                        status: v.status || 'Scheduled',
                        visit_reason: v.visit_reason || '',
                        token_number: v.token_number ?? null,
                    })),
                    activeShifts: shifts || [],
                    onLeaveToday: (leaves || []).length > 0,
                    leaveReason: leaves?.[0]?.reason || '',
                },
            };
        }

        // NURSE VIEW (branch-scoped OP visits & arrivals, zero financial data)
        if (role === 'nurse') {
            const [{ data: todayAppts }, { count: newPatientsToday }] = await Promise.all([
                supabase
                    .from('opdesk_sakhi_clinic_appointments')
                    .select('id, appointment_date, start_time, patient_name_snapshot, patient_phone_snapshot, doctor_name_snapshot, type, status, visit_reason, token_number')
                    .in('clinic_id', scopedClinicIds)
                    .eq('appointment_date', today)
                    .order('start_time', { ascending: true }),
                supabase
                    .from('opdesk_sakhi_clinic_patients')
                    .select('id', { count: 'exact', head: true })
                    .in('clinic_id', scopedClinicIds)
                    .gte('created_at', `${today}T00:00:00`)
                    .lte('created_at', `${today}T23:59:59.999`),
            ]);

            const list = todayAppts || [];
            const statusMap = new Map<string, number>();
            for (const v of list) {
                const st = String(v.status || 'Scheduled');
                statusMap.set(st, (statusMap.get(st) || 0) + 1);
            }

            return {
                success: true,
                role,
                period: { today, month, from, to },
                clinics,
                kpis: {
                    opVisitsToday: list.length,
                    checkedInToday: statusMap.get('Checked-In') || 0,
                    inConsultationToday: statusMap.get('In-Consultation') || 0,
                    completedToday: statusMap.get('Completed') || 0,
                    newPatientsToday: newPatientsToday ?? 0,
                },
                slices: {
                    todayVisitsByStatus: Array.from(statusMap.entries()).map(([status, count]) => ({ status, count })),
                    arrivals: list.map((v: any) => ({
                        id: v.id,
                        time: String(v.start_time || '').slice(0, 5),
                        patient_name: v.patient_name_snapshot || '',
                        doctor_name: v.doctor_name_snapshot || '',
                        type: v.type || 'Consultation',
                        status: v.status || 'Scheduled',
                        token_number: v.token_number ?? null,
                    })),
                },
            };
        }

        // FRONT DESK / RECEPTIONIST / CRO VIEW
        if (role === 'front_desk') {
            const [{ data: todayAppts }, { count: newPatientsToday }, { data: pendingBills }] = await Promise.all([
                supabase
                    .from('opdesk_sakhi_clinic_appointments')
                    .select('id, doctor_id, doctor_name_snapshot, status')
                    .in('clinic_id', scopedClinicIds)
                    .eq('appointment_date', today),
                supabase
                    .from('opdesk_sakhi_clinic_patients')
                    .select('id', { count: 'exact', head: true })
                    .in('clinic_id', scopedClinicIds)
                    .gte('created_at', `${today}T00:00:00`)
                    .lte('created_at', `${today}T23:59:59.999`),
                supabase
                    .from('billing_ledger')
                    .select('id, bill_date, invoice_number, patient_name, service_name, line_total, paid_amount, status')
                    .in('clinic_id', scopedClinicIds)
                    .in('status', ['unpaid', 'partial'])
                    .order('bill_date', { ascending: false })
                    .limit(100),
            ]);

            const docCounts = new Map<string, { doctor_name: string; total: number; scheduled: number; checkedIn: number; completed: number }>();
            for (const a of todayAppts || []) {
                const name = String(a.doctor_name_snapshot || 'Unassigned').trim() || 'Unassigned';
                const entry = docCounts.get(name) || { doctor_name: name, total: 0, scheduled: 0, checkedIn: 0, completed: 0 };
                entry.total += 1;
                if (a.status === 'Scheduled') entry.scheduled += 1;
                else if (a.status === 'Checked-In') entry.checkedIn += 1;
                else if (a.status === 'Completed') entry.completed += 1;
                docCounts.set(name, entry);
            }

            const pendingDues = (pendingBills || []).map((b: any) => {
                const total = round2(Number(b.line_total || 0));
                const paid = round2(Number(b.paid_amount || 0));
                return {
                    id: b.id,
                    bill_date: b.bill_date,
                    invoice_number: b.invoice_number,
                    patient_name: b.patient_name,
                    service_name: b.service_name,
                    line_total: total,
                    paid_amount: paid,
                    balance: Math.max(0, round2(total - paid)),
                    status: b.status,
                };
            });

            const pendingDuesTotal = round2(pendingDues.reduce((s: number, b: any) => s + b.balance, 0));

            return {
                success: true,
                role,
                period: { today, month, from, to },
                clinics,
                kpis: {
                    opVisitsToday: (todayAppts || []).length,
                    newPatientsToday: newPatientsToday ?? 0,
                    pendingDuesTotal,
                    pendingDuesCount: pendingDues.length,
                },
                slices: {
                    appointmentsByDoctor: Array.from(docCounts.values()).sort((a, b) => b.total - a.total),
                    pendingDues: pendingDues.slice(0, 30),
                },
            };
        }

        // CASHIER VIEW
        if (role === 'cashier') {
            const [{ data: todayPayments }, { data: todayExpenses }, { data: pendingBills }, { data: payables }] = await Promise.all([
                supabase
                    .from('billing_payments')
                    .select('entry_type, amount, payment_mode')
                    .in('clinic_id', scopedClinicIds)
                    .eq('paid_date', today),
                supabase
                    .from('opdesk_expenses')
                    .select('direction, amount, payment_mode, payment_status')
                    .in('clinic_id', scopedClinicIds)
                    .eq('expense_date', today),
                supabase
                    .from('billing_ledger')
                    .select('id, bill_date, invoice_number, patient_name, service_name, line_total, paid_amount, status')
                    .in('clinic_id', scopedClinicIds)
                    .in('status', ['unpaid', 'partial'])
                    .order('bill_date', { ascending: false })
                    .limit(100),
                supabase
                    .from('opdesk_expenses')
                    .select('id, expense_date, vendor_name, fee_type, amount, payment_mode, notes')
                    .in('clinic_id', scopedClinicIds)
                    .eq('payment_status', 'payable')
                    .order('expense_date', { ascending: false })
                    .limit(100),
            ]);

            const modeMap = new Map<string, number>();
            let collectionsToday = 0;
            let cashCollectionsToday = 0;
            for (const p of todayPayments || []) {
                const amt = round2(Number(p.amount || 0)) * (p.entry_type === 'refund' ? -1 : 1);
                const mode = String(p.payment_mode || 'cash').toLowerCase();
                collectionsToday = round2(collectionsToday + amt);
                if (mode === 'cash') cashCollectionsToday = round2(cashCollectionsToday + amt);
                modeMap.set(mode, round2((modeMap.get(mode) || 0) + amt));
            }

            let cashOutToday = 0;
            let cashInToday = 0;
            let cashDrawerOut = 0;
            let cashDrawerIn = 0;
            for (const e of todayExpenses || []) {
                if (e.payment_status === 'payable') continue;
                const amt = round2(Number(e.amount || 0));
                const isCash = String(e.payment_mode || 'cash').toLowerCase() === 'cash';
                if (e.direction === 'cash_in') {
                    cashInToday = round2(cashInToday + amt);
                    if (isCash) cashDrawerIn = round2(cashDrawerIn + amt);
                } else {
                    cashOutToday = round2(cashOutToday + amt);
                    if (isCash) cashDrawerOut = round2(cashDrawerOut + amt);
                }
            }

            const netCashInDrawer = round2(cashCollectionsToday + cashDrawerIn - cashDrawerOut);
            const pendingDues = (pendingBills || []).map((b: any) => {
                const total = round2(Number(b.line_total || 0));
                const paid = round2(Number(b.paid_amount || 0));
                return {
                    id: b.id,
                    bill_date: b.bill_date,
                    invoice_number: b.invoice_number,
                    patient_name: b.patient_name,
                    service_name: b.service_name,
                    balance: Math.max(0, round2(total - paid)),
                    status: b.status,
                };
            });

            const pendingDuesTotal = round2(pendingDues.reduce((s: number, b: any) => s + b.balance, 0));
            const pendingPayablesTotal = round2((payables || []).reduce((s: number, p: any) => s + Number(p.amount || 0), 0));

            return {
                success: true,
                role,
                period: { today, month, from, to },
                clinics,
                kpis: {
                    collectionsToday,
                    cashCollectionsToday,
                    cashOutToday,
                    cashInToday,
                    netCashInDrawer,
                    pendingDuesTotal,
                    pendingPayablesTotal,
                },
                slices: {
                    collectionsByMode: Array.from(modeMap.entries()).map(([mode, amount]) => ({ mode, amount })),
                    pendingDues: pendingDues.slice(0, 25),
                    pendingPayables: payables || [],
                },
            };
        }

        // ADMIN VIEW (Org / Clinic Admin)
        const [{ data: paymentsMtd }, { data: pendingBills }, { data: expensesMtd }, { data: apptsMtd }, { data: patientsMtd }] =
            await Promise.all([
                supabase
                    .from('billing_payments')
                    .select('clinic_id, entry_type, amount, payment_mode, paid_date')
                    .in('clinic_id', scopedClinicIds)
                    .gte('paid_date', from)
                    .lte('paid_date', to),
                supabase
                    .from('billing_ledger')
                    .select('clinic_id, line_total, paid_amount, status')
                    .in('clinic_id', scopedClinicIds)
                    .in('status', ['unpaid', 'partial']),
                supabase
                    .from('opdesk_expenses')
                    .select('clinic_id, expense_date, direction, vendor_name, fee_type, amount, payment_status, payment_mode')
                    .in('clinic_id', scopedClinicIds)
                    .gte('expense_date', from)
                    .lte('expense_date', to),
                supabase
                    .from('opdesk_sakhi_clinic_appointments')
                    .select('clinic_id, doctor_id, doctor_name_snapshot, patient_id, appointment_date, status')
                    .in('clinic_id', scopedClinicIds)
                    .gte('appointment_date', from)
                    .lte('appointment_date', to),
                supabase
                    .from('opdesk_sakhi_clinic_patients')
                    .select('clinic_id, created_at')
                    .in('clinic_id', scopedClinicIds)
                    .gte('created_at', `${from}T00:00:00`)
                    .lte('created_at', `${to}T23:59:59.999`),
            ]);

        const { data: billsMtd } = await supabase
            .from('billing_ledger')
            .select('clinic_id, patient_id, bill_date, line_total, paid_amount, status')
            .in('clinic_id', scopedClinicIds)
            .gte('bill_date', from)
            .lte('bill_date', to)
            .neq('status', 'void');

        let collectionsToday = 0;
        let collectionsMtd = 0;
        const collectionsByClinic = new Map<string, number>();
        for (const p of paymentsMtd || []) {
            const amt = round2(Number(p.amount || 0)) * (p.entry_type === 'refund' ? -1 : 1);
            collectionsMtd = round2(collectionsMtd + amt);
            if (p.paid_date === today) collectionsToday = round2(collectionsToday + amt);
            collectionsByClinic.set(p.clinic_id, round2((collectionsByClinic.get(p.clinic_id) || 0) + amt));
        }

        let pendingDues = 0;
        const duesByClinic = new Map<string, number>();
        for (const b of pendingBills || []) {
            const bal = Math.max(0, round2(Number(b.line_total || 0) - Number(b.paid_amount || 0)));
            pendingDues = round2(pendingDues + bal);
            duesByClinic.set(b.clinic_id, round2((duesByClinic.get(b.clinic_id) || 0) + bal));
        }

        let expensesToday = 0;
        let expensesTotalMtd = 0;
        const expensesByClinic = new Map<string, number>();
        const trendMap = new Map<string, { date: string; cash_out: number; cash_in: number }>();
        const feeTypeMap = new Map<string, number>();
        const vendorMap = new Map<string, number>();
        const expModeMap = new Map<string, number>();

        for (const e of expensesMtd || []) {
            const amt = round2(Number(e.amount || 0));
            const dt = String(e.expense_date || '').slice(0, 10);
            const trendRow = trendMap.get(dt) || { date: dt, cash_out: 0, cash_in: 0 };
            if (e.direction === 'cash_in') {
                trendRow.cash_in = round2(trendRow.cash_in + amt);
            } else {
                trendRow.cash_out = round2(trendRow.cash_out + amt);
                if (e.payment_status !== 'payable') {
                    expensesTotalMtd = round2(expensesTotalMtd + amt);
                    if (dt === today) expensesToday = round2(expensesToday + amt);
                    expensesByClinic.set(e.clinic_id, round2((expensesByClinic.get(e.clinic_id) || 0) + amt));
                }
                const fee = String(e.fee_type || 'General').trim() || 'General';
                const vendor = String(e.vendor_name || 'Unspecified').trim() || 'Unspecified';
                const mode = String(e.payment_mode || 'Cash').trim() || 'Cash';
                feeTypeMap.set(fee, round2((feeTypeMap.get(fee) || 0) + amt));
                vendorMap.set(vendor, round2((vendorMap.get(vendor) || 0) + amt));
                expModeMap.set(mode, round2((expModeMap.get(mode) || 0) + amt));
            }
            trendMap.set(dt, trendRow);
        }

        let opVisitsToday = 0;
        const visitsByClinic = new Map<string, number>();
        const docStats = new Map<string, { doctor_name: string; op_visits: number; completed: number; revenue: number }>();
        const patientDateDoctor = new Map<string, string>();

        for (const a of apptsMtd || []) {
            if (a.appointment_date === today) opVisitsToday += 1;
            visitsByClinic.set(a.clinic_id, (visitsByClinic.get(a.clinic_id) || 0) + 1);
            const docName = String(a.doctor_name_snapshot || 'Unassigned').trim() || 'Unassigned';
            const ds = docStats.get(docName) || { doctor_name: docName, op_visits: 0, completed: 0, revenue: 0 };
            ds.op_visits += 1;
            if (a.status === 'Completed') ds.completed += 1;
            docStats.set(docName, ds);
            if (a.patient_id && a.appointment_date) {
                patientDateDoctor.set(`${a.patient_id}:${a.appointment_date}`, docName);
            }
        }

        for (const b of billsMtd || []) {
            if (b.patient_id && b.bill_date) {
                const docName = patientDateDoctor.get(`${b.patient_id}:${b.bill_date}`);
                if (docName && docStats.has(docName)) {
                    const ds = docStats.get(docName)!;
                    ds.revenue = round2(ds.revenue + Number(b.line_total || 0));
                }
            }
        }

        let newPatientsToday = 0;
        const patientsByClinic = new Map<string, number>();
        for (const p of patientsMtd || []) {
            const dt = String(p.created_at || '').slice(0, 10);
            if (dt === today) newPatientsToday += 1;
            patientsByClinic.set(p.clinic_id, (patientsByClinic.get(p.clinic_id) || 0) + 1);
        }

        const branchComparison = clinics
            .filter((c: any) => scopedClinicIds.includes(c.id))
            .map((c: any) => {
                const col = collectionsByClinic.get(c.id) || 0;
                const exp = expensesByClinic.get(c.id) || 0;
                return {
                    clinic_id: c.id,
                    clinic_name: c.name,
                    branch_code: c.branch_code || '',
                    collections: col,
                    pending_dues: duesByClinic.get(c.id) || 0,
                    expenses: exp,
                    net_cash: round2(col - exp),
                    op_visits: visitsByClinic.get(c.id) || 0,
                    new_patients: patientsByClinic.get(c.id) || 0,
                };
            });

        return {
            success: true,
            role,
            period: { today, month, from, to },
            clinics,
            kpis: {
                collectionsToday,
                collectionsMtd,
                pendingDues,
                expensesToday,
                expensesMtd: expensesTotalMtd,
                netCashToday: round2(collectionsToday - expensesToday),
                netCashMtd: round2(collectionsMtd - expensesTotalMtd),
                opVisitsToday,
                opVisitsMtd: (apptsMtd || []).length,
                newPatientsToday,
                newPatientsMtd: (patientsMtd || []).length,
            },
            slices: {
                branchComparison,
                expensesTrend: Array.from(trendMap.values()).sort((a, b) => a.date.localeCompare(b.date)),
                expenseBreakdown: {
                    byFeeType: Array.from(feeTypeMap.entries()).map(([name, amount]) => ({ name, amount })).sort((a, b) => b.amount - a.amount),
                    byVendor: Array.from(vendorMap.entries()).map(([name, amount]) => ({ name, amount })).sort((a, b) => b.amount - a.amount).slice(0, 15),
                    byMode: Array.from(expModeMap.entries()).map(([name, amount]) => ({ name, amount })).sort((a, b) => b.amount - a.amount),
                },
                doctorSummary: Array.from(docStats.values()).sort((a, b) => b.op_visits - a.op_visits),
            },
        };
    }
}
