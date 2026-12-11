-- 039_allow_shared_patient_mobile.sql
-- Allow multiple family members / partners in the same clinic to share a mobile number,
-- while enforcing unique PatientId (uhid) per clinic instead of globally.

BEGIN;

ALTER TABLE public.opdesk_sakhi_clinic_patients
  DROP CONSTRAINT IF EXISTS unique_tenant_mobile;
DROP INDEX IF EXISTS public.unique_tenant_mobile;

ALTER TABLE public.opdesk_sakhi_clinic_patients
  DROP CONSTRAINT IF EXISTS uq_clinic_patient_mobile;

CREATE INDEX IF NOT EXISTS idx_clinic_patient_mobile
  ON public.opdesk_sakhi_clinic_patients (clinic_id, mobile);

ALTER TABLE public.opdesk_sakhi_clinic_patients
  DROP CONSTRAINT IF EXISTS sakhi_clinic_patients_uhid_key;
DROP INDEX IF EXISTS public.sakhi_clinic_patients_uhid_key;

CREATE UNIQUE INDEX IF NOT EXISTS uq_clinic_patient_uhid
  ON public.opdesk_sakhi_clinic_patients (clinic_id, uhid);

COMMIT;
