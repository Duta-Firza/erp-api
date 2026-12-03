-- LEV-01 / LEV-02 / ADR 0009: leave_settings, leave_types and leave_policies are tenant tables.
-- Hand-written: drizzle-kit does not manage RLS, policies, grants or data backfills.
--   leave_settings  tenant_isolation (ALL). One row per company; erp_app may not delete it.
--   leave_types     tenant_isolation (ALL). Archived, never deleted.
--   leave_policies  tenant_isolation (ALL). One per type; never deleted.
--
-- Backfill: every existing company gets its leave_settings row (leave_start_date = the migration
-- date in its timezone) and one type and policy per template of src/leave/types/
-- leave-type-templates.ts (the values below are generated from it; a test compares them), each
-- audited as leave_type · create with the template code and the system as actor. A template the
-- company already has is skipped, so running it twice creates nothing new. FORCE RLS applies to the
-- owner too, so the block sets each company's tenant setting before writing (ADR 0009 amendment).

ALTER TABLE "leave_settings" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "leave_settings" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON "leave_settings"
  USING (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid)
  WITH CHECK (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid);--> statement-breakpoint
REVOKE DELETE ON "leave_settings" FROM erp_app;--> statement-breakpoint

ALTER TABLE "leave_types" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "leave_types" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON "leave_types"
  USING (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid)
  WITH CHECK (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid);--> statement-breakpoint
REVOKE DELETE ON "leave_types" FROM erp_app;--> statement-breakpoint

ALTER TABLE "leave_policies" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "leave_policies" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON "leave_policies"
  USING (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid)
  WITH CHECK (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid);--> statement-breakpoint
REVOKE DELETE ON "leave_policies" FROM erp_app;--> statement-breakpoint

DO $$
DECLARE
  company record;
  tpl record;
  type_id uuid;
BEGIN
  FOR company IN SELECT id, default_timezone FROM companies ORDER BY id LOOP
    PERFORM set_config('app.company_id', company.id::text, true);
    INSERT INTO leave_settings (company_id, leave_start_date)
      VALUES (company.id, (now() AT TIME ZONE company.default_timezone)::date)
      ON CONFLICT (company_id) DO NOTHING;
    IF FOUND THEN
      INSERT INTO audit_logs (actor_type, company_id, entity_type, entity_id, action, metadata)
        VALUES ('system', company.id, 'leave_settings', company.id::text, 'create',
          jsonb_build_object('source', 'migration'));
    END IF;
    FOR tpl IN SELECT * FROM (VALUES
      ('ANNUAL', 'Cuti tahunan', 'annual', 'blue', true, 'Sesuai UU 27/2026 Pasal 118: 12 hari kerja setahun setelah 12 bulan bekerja, dibayar penuh. Cuti bersama tidak memotong cuti tahunan.', 1::int, 'working_days', true, 'upfront', 12::numeric, 12::int, NULL::int, true, 6::numeric, 6::int, 0::numeric, true, 3::int, 0::int, NULL::numeric, NULL::numeric, NULL::text, 'none', NULL::int, '{permanent,contract,probation}'::text[], 'any', true),
      ('SICK', 'Sakit', 'sick', 'red', true, 'Sesuai UU 27/2026 Pasal 149: pekerja yang sakit tetap dibayar. Surat dokter diperlukan untuk sakit 2 hari atau lebih.', 2::int, 'working_days', false, 'none', NULL::numeric, 0::int, NULL::int, true, 0::numeric, NULL::int, 0::numeric, true, 0::int, 14::int, NULL::numeric, NULL::numeric, NULL::text, 'optional', 2::int, '{permanent,contract,probation,intern,freelance}'::text[], 'any', true),
      ('MENSTRUAL', 'Cuti haid', 'menstrual', 'pink', true, 'Sesuai UU 27/2026 Pasal 120: pekerja perempuan yang merasakan sakit saat haid tidak wajib bekerja hingga 2 hari, dibayar.', 3::int, 'working_days', false, 'none', NULL::numeric, 0::int, NULL::int, true, 0::numeric, NULL::int, 0::numeric, false, 0::int, 3::int, 2::numeric, 2::numeric, 'month', 'none', NULL::int, '{permanent,contract,probation,intern,freelance}'::text[], 'female', true),
      ('MATERNITY', 'Cuti melahirkan', 'maternity', 'pink', true, 'Sesuai UU 27/2026 Pasal 121 dan UU 4/2024: paling sedikit 3 bulan, dengan surat dokter atau bidan yang menyebut perkiraan tanggal lahir.', 4::int, 'calendar_days', false, 'none', NULL::numeric, 0::int, NULL::int, true, 0::numeric, NULL::int, 0::numeric, false, 0::int, 7::int, 92::numeric, NULL::numeric, NULL::text, 'required', NULL::int, '{permanent,contract,probation,intern,freelance}'::text[], 'female', true),
      ('MATERNITY_EXT', 'Perpanjangan cuti melahirkan', 'maternity', 'pink', true, 'Sesuai UU 27/2026 Pasal 121 dan UU 4/2024: hingga 3 bulan tambahan dengan surat dokter untuk kondisi khusus. Bulan ke-4 dibayar penuh, bulan ke-5 dan ke-6 dibayar 75%.', 5::int, 'calendar_days', false, 'none', NULL::numeric, 0::int, NULL::int, true, 0::numeric, NULL::int, 0::numeric, false, 0::int, 7::int, 92::numeric, NULL::numeric, NULL::text, 'required', NULL::int, '{permanent,contract,probation,intern,freelance}'::text[], 'female', true),
      ('MISCARRIAGE', 'Istirahat keguguran', 'miscarriage', 'pink', true, 'Sesuai UU 27/2026 Pasal 121: istirahat 1,5 bulan atau sesuai surat dokter, dokter kandungan, atau bidan, dibayar penuh.', 6::int, 'calendar_days', false, 'none', NULL::numeric, 0::int, NULL::int, true, 0::numeric, NULL::int, 0::numeric, false, 0::int, 14::int, NULL::numeric, NULL::numeric, NULL::text, 'required', NULL::int, '{permanent,contract,probation,intern,freelance}'::text[], 'female', true),
      ('PATERNITY', 'Pendampingan istri melahirkan', 'paternity', 'purple', true, 'Sesuai UU 27/2026 Pasal 124 dan UU 4/2024: 2 hari saat istri melahirkan, ditambah hingga 3 hari.', 7::int, 'working_days', false, 'none', NULL::numeric, 0::int, NULL::int, true, 0::numeric, NULL::int, 0::numeric, false, 0::int, 7::int, 5::numeric, NULL::numeric, NULL::text, 'optional', NULL::int, '{permanent,contract,probation,intern,freelance}'::text[], 'male', true),
      ('SPOUSE_MISCARRIAGE', 'Pendampingan istri keguguran', 'paternity', 'purple', true, 'Sesuai UU 27/2026 Pasal 124 dan UU 4/2024: 2 hari saat istri keguguran, dibayar.', 8::int, 'working_days', false, 'none', NULL::numeric, 0::int, NULL::int, true, 0::numeric, NULL::int, 0::numeric, false, 0::int, 7::int, 2::numeric, NULL::numeric, NULL::text, 'optional', NULL::int, '{permanent,contract,probation,intern,freelance}'::text[], 'male', true),
      ('MARRIAGE', 'Menikah', 'special', 'purple', true, 'Sesuai UU 27/2026 Pasal 149: menikah, dibayar 3 hari.', 9::int, 'working_days', false, 'none', NULL::numeric, 0::int, NULL::int, true, 0::numeric, NULL::int, 0::numeric, false, 7::int, 0::int, 3::numeric, NULL::numeric, NULL::text, 'optional', NULL::int, '{permanent,contract,probation,intern,freelance}'::text[], 'any', true),
      ('CHILD_MARRIAGE', 'Menikahkan anak', 'special', 'purple', true, 'Sesuai UU 27/2026 Pasal 149: menikahkan anak, dibayar 2 hari.', 10::int, 'working_days', false, 'none', NULL::numeric, 0::int, NULL::int, true, 0::numeric, NULL::int, 0::numeric, false, 7::int, 0::int, 2::numeric, NULL::numeric, NULL::text, 'optional', NULL::int, '{permanent,contract,probation,intern,freelance}'::text[], 'any', true),
      ('CHILD_RITE', 'Khitanan atau baptis anak', 'special', 'purple', true, 'Sesuai UU 27/2026 Pasal 149: mengkhitankan atau membaptis anak, dibayar 2 hari.', 11::int, 'working_days', false, 'none', NULL::numeric, 0::int, NULL::int, true, 0::numeric, NULL::int, 0::numeric, false, 3::int, 0::int, 2::numeric, NULL::numeric, NULL::text, 'optional', NULL::int, '{permanent,contract,probation,intern,freelance}'::text[], 'any', true),
      ('BEREAVEMENT', 'Duka: suami/istri, orang tua, mertua, anak atau menantu', 'special', 'purple', true, 'Sesuai UU 27/2026 Pasal 149: suami/istri, orang tua, mertua, anak, atau menantu meninggal dunia, dibayar 2 hari.', 12::int, 'working_days', false, 'none', NULL::numeric, 0::int, NULL::int, true, 0::numeric, NULL::int, 0::numeric, false, 0::int, 7::int, 2::numeric, NULL::numeric, NULL::text, 'optional', NULL::int, '{permanent,contract,probation,intern,freelance}'::text[], 'any', true),
      ('BEREAVEMENT_HOUSEHOLD', 'Duka: anggota keluarga serumah', 'special', 'purple', true, 'Sesuai UU 27/2026 Pasal 149: anggota keluarga dalam satu rumah meninggal dunia, dibayar 1 hari.', 13::int, 'working_days', false, 'none', NULL::numeric, 0::int, NULL::int, true, 0::numeric, NULL::int, 0::numeric, false, 0::int, 7::int, 1::numeric, NULL::numeric, NULL::text, 'optional', NULL::int, '{permanent,contract,probation,intern,freelance}'::text[], 'any', true),
      ('LONG_REST', 'Istirahat panjang', 'long_rest', 'teal', true, 'Sesuai UU 27/2026 Pasal 118: 30 hari setiap 5 tahun masa kerja, dibayar penuh. Yang mengambilnya tidak berhak atas cuti tahunan pada tahun itu.', 14::int, 'calendar_days', true, 'milestone', 30::numeric, 0::int, 5::int, true, NULL::numeric, 12::int, 0::numeric, false, 30::int, 0::int, 30::numeric, NULL::numeric, NULL::text, 'none', NULL::int, '{permanent,contract,probation}'::text[], 'any', true),
      ('PILGRIMAGE', 'Ibadah haji', 'religious', 'green', true, 'Sesuai UU 27/2026 Pasal 119: kesempatan menjalankan ibadah, dibayar. Panjangnya kebijakan perusahaan: hingga 50 hari, sekali selama bekerja.', 15::int, 'calendar_days', false, 'none', NULL::numeric, 0::int, NULL::int, true, 0::numeric, NULL::int, 0::numeric, false, 30::int, 0::int, 50::numeric, 50::numeric, 'employment', 'required', NULL::int, '{permanent,contract,probation,intern,freelance}'::text[], 'any', true),
      ('STATE_DUTY', 'Kewajiban terhadap negara', 'other', 'amber', true, 'Sesuai UU 27/2026 Pasal 149: menjalankan kewajiban terhadap negara, dibayar. Lampirkan surat panggilan.', 16::int, 'working_days', false, 'none', NULL::numeric, 0::int, NULL::int, true, 0::numeric, NULL::int, 0::numeric, true, 0::int, 7::int, NULL::numeric, NULL::numeric, NULL::text, 'required', NULL::int, '{permanent,contract,probation,intern,freelance}'::text[], 'any', true),
      ('UNPAID', 'Cuti di luar tanggungan', 'unpaid', 'gray', false, 'Kebijakan perusahaan. Sesuai UU 27/2026 Pasal 149 ayat 1: tidak bekerja, tidak dibayar.', 17::int, 'working_days', false, 'none', NULL::numeric, 0::int, NULL::int, true, 0::numeric, NULL::int, 0::numeric, true, 7::int, 0::int, NULL::numeric, NULL::numeric, NULL::text, 'optional', NULL::int, '{permanent,contract,probation}'::text[], 'any', true)
    ) AS t(code, name, category, color, paid, description, sort_order, counting, tracks_balance,
      accrual_method, entitlement_days, eligibility_months, milestone_years, first_year_proration,
      carry_over_max_days, carry_over_expiry_months, negative_limit_days, allow_half_day,
      min_notice_days, max_backdate_days, max_days_per_request, period_limit_days,
      period_limit_unit, attachment_mode, attachment_required_from_days,
      eligible_employment_types, eligible_gender, self_service)
    LOOP
      type_id := NULL;
      IF NOT EXISTS (SELECT 1 FROM leave_types
          WHERE company_id = company.id AND (template_code = tpl.code OR code = tpl.code)) THEN
        INSERT INTO leave_types (company_id, code, name, category, description, color, paid,
            template_code, sort_order)
          VALUES (company.id, tpl.code, tpl.name, tpl.category, tpl.description, tpl.color, tpl.paid,
            tpl.code, tpl.sort_order)
          RETURNING id INTO type_id;
        INSERT INTO leave_policies (company_id, leave_type_id, counting, tracks_balance,
            accrual_method, entitlement_days, eligibility_months, milestone_years,
            first_year_proration, carry_over_max_days, carry_over_expiry_months,
            negative_limit_days, allow_half_day, min_notice_days, max_backdate_days,
            max_days_per_request, period_limit_days, period_limit_unit, attachment_mode,
            attachment_required_from_days, eligible_employment_types, eligible_gender, self_service)
          VALUES (company.id, type_id, tpl.counting, tpl.tracks_balance, tpl.accrual_method,
            tpl.entitlement_days, tpl.eligibility_months, tpl.milestone_years,
            tpl.first_year_proration, tpl.carry_over_max_days, tpl.carry_over_expiry_months,
            tpl.negative_limit_days, tpl.allow_half_day, tpl.min_notice_days, tpl.max_backdate_days,
            tpl.max_days_per_request, tpl.period_limit_days, tpl.period_limit_unit,
            tpl.attachment_mode, tpl.attachment_required_from_days, tpl.eligible_employment_types,
            tpl.eligible_gender, tpl.self_service);
        INSERT INTO audit_logs (actor_type, company_id, entity_type, entity_id, action, metadata)
          VALUES ('system', company.id, 'leave_type', type_id::text, 'create',
            jsonb_build_object('templateCode', tpl.code, 'source', 'migration'));
      END IF;
    END LOOP;
  END LOOP;
  PERFORM set_config('app.company_id', '', true);
END;
$$;
