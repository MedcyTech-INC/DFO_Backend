import { Module } from '@nestjs/common';
import { V2SupabaseService } from './v2-supabase.service';
import { V2AuthGuard } from './v2-auth.guard';
import { V2ClinicsController } from './controllers/v2-clinics.controller';
import { V2PatientsController } from './controllers/v2-patients.controller';
import { V2DoctorsController } from './controllers/v2-doctors.controller';
import { V2TreatmentsController } from './controllers/v2-treatments.controller';
import { V2OpVisitsController } from './controllers/v2-op-visits.controller';
import { V2BillingController } from './controllers/v2-billing.controller';
import { V2ExpensesController } from './controllers/v2-expenses.controller';
import { V2DashboardController } from './controllers/v2-dashboard.controller';
import { V2StaffController } from './controllers/v2-staff.controller';
import { V2LeadsController } from './controllers/v2-leads.controller';

@Module({
    controllers: [
        V2ClinicsController,
        V2PatientsController,
        V2DoctorsController,
        V2TreatmentsController,
        V2OpVisitsController,
        V2BillingController,
        V2ExpensesController,
        V2DashboardController,
        V2StaffController,
        V2LeadsController,
    ],
    providers: [
        V2SupabaseService,
        V2AuthGuard,
    ],
})
export class V2Module {}
