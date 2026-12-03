import type { INestApplicationContext } from '@nestjs/common';
import { DbContext } from '../../db/db-context';
import type { CompanyRow, EmploymentType, WorkArrangement } from '../../db/schema';
import { PasswordHasher } from '../../iam/passwords/password-hasher';
import { UsersService } from '../../iam/users/users.service';
import { CompanySettingsService } from '../../org/company-settings/company-settings.service';
import { DepartmentsService } from '../../org/departments/departments.service';
import { JobLevelsService } from '../../org/positions/job-levels.service';
import { PositionsService } from '../../org/positions/positions.service';
import { WorkLocationsService } from '../../org/work-locations/work-locations.service';
import { EmployeeReader } from '../../people/employees/employee-reader';
import { EmployeesService } from '../../people/employees/employees.service';
import type { CliIo } from '../cli-io';

interface SeedCompanyStructure {
  readonly departments: readonly { code: string; name: string; parent?: string }[];
  readonly jobLevels: readonly { name: string; rank: number }[];
  readonly positions: readonly {
    code: string;
    title: string;
    department: string;
    jobLevel: string;
  }[];
  readonly locations: readonly {
    code: string;
    name: string;
    address: string;
    latitude: number;
    longitude: number;
    radiusM?: number;
  }[];
  /** The department whose head is the first employee listed for the company. */
  readonly headOf?: string;
}

interface SeedEmployee {
  readonly email: string;
  readonly fullName: string;
  readonly phone?: string;
  readonly company: string;
  readonly employeeNo: string;
  readonly employmentType: EmploymentType;
  readonly workArrangement: WorkArrangement;
  readonly department: string;
  readonly position: string;
  readonly location: string;
  /** The manager's email, in the same company. */
  readonly manager?: string;
  readonly joinDate: string;
  readonly contractEndDate?: string;
  /** A new account without a password, to try invitations (IAM-03). */
  readonly withoutPassword?: true;
  /** Shows the phone in the directory (PPL-05, PPL-03), as a local example. */
  readonly showPhoneInDirectory?: true;
}

const LEVELS = [
  { name: 'Staff', rank: 1 },
  { name: 'Supervisor', rank: 3 },
  { name: 'Manager', rank: 5 },
];

/** Departments, job levels, positions and work locations per seeded company (PPL-01 seed). */
export const SEED_STRUCTURE: Readonly<Record<string, SeedCompanyStructure>> = {
  DF: {
    departments: [
      { code: 'OPS', name: 'Operasional' },
      { code: 'OPS-FIELD', name: 'Operasional Lapangan', parent: 'OPS' },
      { code: 'FIN', name: 'Keuangan' },
      { code: 'HR', name: 'SDM' },
    ],
    jobLevels: LEVELS,
    positions: [
      { code: 'OPS-MGR', title: 'Manajer Operasional', department: 'OPS', jobLevel: 'Manager' },
      {
        code: 'FIELD-SPV',
        title: 'Supervisor Lapangan',
        department: 'OPS-FIELD',
        jobLevel: 'Supervisor',
      },
      { code: 'FIELD-STF', title: 'Staf Lapangan', department: 'OPS-FIELD', jobLevel: 'Staff' },
      { code: 'FIN-STF', title: 'Staf Keuangan', department: 'FIN', jobLevel: 'Staff' },
      { code: 'HR-STF', title: 'Staf SDM', department: 'HR', jobLevel: 'Staff' },
    ],
    locations: [
      {
        code: 'HQ-JKT',
        name: 'Kantor Pusat Jakarta',
        address: 'Jl. Jend. Sudirman, Jakarta Pusat',
        latitude: -6.2088,
        longitude: 106.8456,
      },
      {
        code: 'SITE-BKS',
        name: 'Site Bekasi',
        address: 'Kawasan Industri, Bekasi',
        latitude: -6.2383,
        longitude: 106.9756,
        radiusM: 300,
      },
    ],
    headOf: 'OPS',
  },
  DF18: {
    departments: [
      { code: 'OPS', name: 'Operasional' },
      { code: 'SALES', name: 'Penjualan' },
    ],
    jobLevels: LEVELS,
    positions: [
      { code: 'OPS-MGR', title: 'Manajer Operasional', department: 'OPS', jobLevel: 'Manager' },
      { code: 'FIELD-STF', title: 'Staf Lapangan', department: 'OPS', jobLevel: 'Staff' },
      { code: 'SALES-STF', title: 'Staf Penjualan', department: 'SALES', jobLevel: 'Staff' },
    ],
    locations: [
      {
        code: 'HQ-TGR',
        name: 'Kantor Tangerang',
        address: 'BSD City, Tangerang Selatan',
        latitude: -6.3017,
        longitude: 106.6522,
      },
    ],
    headOf: 'OPS',
  },
  DFT: {
    departments: [{ code: 'OPS', name: 'Operasional' }],
    jobLevels: LEVELS,
    positions: [
      { code: 'SITE-SPV', title: 'Supervisor Site', department: 'OPS', jobLevel: 'Supervisor' },
      { code: 'FIELD-STF', title: 'Staf Lapangan', department: 'OPS', jobLevel: 'Staff' },
    ],
    locations: [
      {
        code: 'SITE-MKS',
        name: 'Site Makassar',
        address: 'Jl. Urip Sumoharjo, Makassar',
        latitude: -5.1477,
        longitude: 119.4327,
        radiusM: 200,
      },
    ],
    headOf: 'OPS',
  },
};

/**
 * Fourteen employments across DF, DF18 and DFT. Rina Wijaya works for both DF and DF18 (one person,
 * one login, two employee records). Siti Rahayu shows her phone in the directory (PPL-03). Managers
 * come first within each company. The last two DFT employees have no password yet (IAM-03
 * invitations); every other one signs in with the seed password.
 */
export const SEED_EMPLOYEES: readonly SeedEmployee[] = [
  {
    email: 'andi.pratama@example.test',
    fullName: 'Andi Pratama',
    phone: '+6281211110001',
    company: 'DF',
    employeeNo: 'DF-0001',
    employmentType: 'permanent',
    workArrangement: 'office',
    department: 'OPS',
    position: 'OPS-MGR',
    location: 'HQ-JKT',
    joinDate: '2021-03-01',
  },
  {
    email: 'siti.rahayu@example.test',
    fullName: 'Siti Rahayu',
    phone: '+6281211110002',
    showPhoneInDirectory: true,
    company: 'DF',
    employeeNo: 'DF-0002',
    employmentType: 'permanent',
    workArrangement: 'field',
    department: 'OPS-FIELD',
    position: 'FIELD-SPV',
    location: 'SITE-BKS',
    manager: 'andi.pratama@example.test',
    joinDate: '2022-07-11',
  },
  {
    email: 'budi.santoso@example.test',
    fullName: 'Budi Santoso',
    company: 'DF',
    employeeNo: 'DF-0003',
    employmentType: 'contract',
    workArrangement: 'field',
    department: 'OPS-FIELD',
    position: 'FIELD-STF',
    location: 'SITE-BKS',
    manager: 'siti.rahayu@example.test',
    joinDate: '2026-01-05',
    contractEndDate: '2026-12-31',
  },
  {
    email: 'dewi.lestari@example.test',
    fullName: 'Dewi Lestari',
    company: 'DF',
    employeeNo: 'DF-0004',
    employmentType: 'permanent',
    workArrangement: 'hybrid',
    department: 'FIN',
    position: 'FIN-STF',
    location: 'HQ-JKT',
    manager: 'andi.pratama@example.test',
    joinDate: '2023-02-13',
  },
  {
    email: 'rina.wijaya@example.test',
    fullName: 'Rina Wijaya',
    phone: '+6281211110005',
    company: 'DF',
    employeeNo: 'DF-0005',
    employmentType: 'permanent',
    workArrangement: 'office',
    department: 'HR',
    position: 'HR-STF',
    location: 'HQ-JKT',
    joinDate: '2020-09-01',
  },
  {
    email: 'hendra.gunawan@example.test',
    fullName: 'Hendra Gunawan',
    company: 'DF18',
    employeeNo: 'DF18-001',
    employmentType: 'permanent',
    workArrangement: 'office',
    department: 'OPS',
    position: 'OPS-MGR',
    location: 'HQ-TGR',
    joinDate: '2022-01-03',
  },
  {
    email: 'maya.sari@example.test',
    fullName: 'Maya Sari',
    company: 'DF18',
    employeeNo: 'DF18-002',
    employmentType: 'permanent',
    workArrangement: 'remote',
    department: 'SALES',
    position: 'SALES-STF',
    location: 'HQ-TGR',
    manager: 'hendra.gunawan@example.test',
    joinDate: '2024-05-06',
  },
  {
    email: 'agus.setiawan@example.test',
    fullName: 'Agus Setiawan',
    company: 'DF18',
    employeeNo: 'DF18-003',
    employmentType: 'probation',
    workArrangement: 'field',
    department: 'OPS',
    position: 'FIELD-STF',
    location: 'HQ-TGR',
    manager: 'hendra.gunawan@example.test',
    joinDate: '2026-10-01',
    contractEndDate: '2026-12-31',
  },
  {
    email: 'rina.wijaya@example.test',
    fullName: 'Rina Wijaya',
    company: 'DF18',
    employeeNo: 'DF18-004',
    employmentType: 'freelance',
    workArrangement: 'hybrid',
    department: 'SALES',
    position: 'SALES-STF',
    location: 'HQ-TGR',
    manager: 'hendra.gunawan@example.test',
    joinDate: '2025-04-14',
  },
  {
    email: 'yusuf.hidayat@example.test',
    fullName: 'Yusuf Hidayat',
    company: 'DFT',
    employeeNo: 'DFT-001',
    employmentType: 'permanent',
    workArrangement: 'field',
    department: 'OPS',
    position: 'SITE-SPV',
    location: 'SITE-MKS',
    joinDate: '2023-08-21',
  },
  {
    email: 'nur.aisyah@example.test',
    fullName: 'Nur Aisyah',
    company: 'DFT',
    employeeNo: 'DFT-002',
    employmentType: 'intern',
    workArrangement: 'field',
    department: 'OPS',
    position: 'FIELD-STF',
    location: 'SITE-MKS',
    manager: 'yusuf.hidayat@example.test',
    joinDate: '2026-09-01',
    contractEndDate: '2027-02-28',
  },
  {
    email: 'fajar.ramadhan@example.test',
    fullName: 'Fajar Ramadhan',
    company: 'DFT',
    employeeNo: 'DFT-003',
    employmentType: 'contract',
    workArrangement: 'field',
    department: 'OPS',
    position: 'FIELD-STF',
    location: 'SITE-MKS',
    manager: 'yusuf.hidayat@example.test',
    joinDate: '2025-11-03',
    contractEndDate: '2026-11-02',
  },
  // IAM-03: two employees who never signed in, to try invitations (no password, not invited yet).
  {
    email: 'wahyu.saputra@example.test',
    fullName: 'Wahyu Saputra',
    company: 'DFT',
    employeeNo: 'DFT-004',
    employmentType: 'contract',
    workArrangement: 'field',
    department: 'OPS',
    position: 'FIELD-STF',
    location: 'SITE-MKS',
    manager: 'yusuf.hidayat@example.test',
    joinDate: '2026-11-16',
    contractEndDate: '2027-11-15',
    withoutPassword: true,
  },
  {
    email: 'lina.marlina@example.test',
    fullName: 'Lina Marlina',
    company: 'DFT',
    employeeNo: 'DFT-005',
    employmentType: 'probation',
    workArrangement: 'field',
    department: 'OPS',
    position: 'FIELD-STF',
    location: 'SITE-MKS',
    manager: 'yusuf.hidayat@example.test',
    joinDate: '2026-12-01',
    contractEndDate: '2027-02-28',
    withoutPassword: true,
  },
];

/**
 * Seeds the company structure and the employees (PPL-01), idempotently: records are found by code
 * or by active employment and left as they are. One tenant transaction per company.
 */
export async function seedPeople(
  app: INestApplicationContext,
  companies: ReadonlyMap<string, CompanyRow>,
  password: string,
  io: Pick<CliIo, 'out'>,
): Promise<void> {
  const users = app.get(UsersService);
  const passwordHash = await app.get(PasswordHasher).hash(password);
  const db = app.get(DbContext);

  for (const [code, structure] of Object.entries(SEED_STRUCTURE)) {
    const company = companies.get(code);
    if (company === undefined) {
      continue;
    }
    const companyId = company.id;
    const created = await db.withTenant(companyId, async () => {
      const refs = await seedStructure(app, companyId, structure);
      let hired = 0;
      const employeeIds = new Map<string, string>();
      for (const seed of SEED_EMPLOYEES.filter((item) => item.company === code)) {
        let user = await users.findByEmail(seed.email);
        if (user === undefined) {
          user = await users.create({
            email: seed.email,
            fullName: seed.fullName,
            phone: seed.phone ?? null,
            locale: await app.get(CompanySettingsService).defaultLocale(companyId),
            passwordHash: seed.withoutPassword === true ? null : passwordHash,
          });
        }
        if (seed.showPhoneInDirectory === true && !user.showPhoneInDirectory) {
          // Also on an earlier seed: the phone only when the person has none yet.
          user = await users.updateProfile(user.id, {
            showPhoneInDirectory: true,
            ...(user.phone === null && seed.phone !== undefined ? { phone: seed.phone } : {}),
          });
        }
        const existing = await app.get(EmployeeReader).activeIdOfUser(companyId, user.id);
        if (existing !== undefined) {
          employeeIds.set(seed.email, existing);
          continue;
        }
        const { employee } = await app.get(EmployeesService).create(companyId, {
          email: seed.email,
          fullName: seed.fullName,
          employeeNo: seed.employeeNo,
          employmentType: seed.employmentType,
          workArrangement: seed.workArrangement,
          departmentId: refs.departments.get(seed.department) ?? null,
          managerEmployeeId:
            seed.manager === undefined ? null : (employeeIds.get(seed.manager) ?? null),
          workLocationId: refs.locations.get(seed.location) ?? null,
          joinDate: seed.joinDate,
          contractEndDate: seed.contractEndDate ?? null,
          positions: [{ positionId: refs.positions.get(seed.position) ?? '', isPrimary: true }],
        });
        employeeIds.set(seed.email, employee.employee.id);
        hired += 1;
      }
      const head = SEED_EMPLOYEES.find((item) => item.company === code);
      const headDepartment =
        structure.headOf === undefined ? undefined : refs.departments.get(structure.headOf);
      const headEmployee = head === undefined ? undefined : employeeIds.get(head.email);
      if (headDepartment !== undefined && headEmployee !== undefined) {
        const departments = app.get(DepartmentsService);
        const current = await departments.find(companyId, headDepartment);
        if (current?.headEmployeeId === null) {
          await departments.update(companyId, headDepartment, { headEmployeeId: headEmployee });
        }
      }
      return hired;
    });
    if (created > 0) {
      io.out(
        `Seeded ${created} employees of ${code} with its departments, positions and locations.`,
      );
    }
  }
}

async function seedStructure(
  app: INestApplicationContext,
  companyId: string,
  structure: SeedCompanyStructure,
) {
  const departmentsService = app.get(DepartmentsService);
  const departments = new Map(
    (await departmentsService.list(companyId, { includeArchived: true })).map((row) => [
      row.code,
      row.id,
    ]),
  );
  for (const item of structure.departments) {
    if (!departments.has(item.code)) {
      const row = await departmentsService.create(companyId, {
        code: item.code,
        name: item.name,
        parentId: item.parent === undefined ? null : (departments.get(item.parent) ?? null),
      });
      departments.set(item.code, row.id);
    }
  }

  const levelsService = app.get(JobLevelsService);
  const levels = new Map(
    (await levelsService.list(companyId, { includeArchived: true })).map((row) => [
      row.name,
      row.id,
    ]),
  );
  for (const item of structure.jobLevels) {
    if (!levels.has(item.name)) {
      levels.set(item.name, (await levelsService.create(companyId, item)).id);
    }
  }

  const positionsService = app.get(PositionsService);
  const positions = new Map(
    (await positionsService.list(companyId, { includeArchived: true, limit: 100 })).data.map(
      (view) => [view.position.code, view.position.id],
    ),
  );
  for (const item of structure.positions) {
    if (!positions.has(item.code)) {
      const view = await positionsService.create(companyId, {
        code: item.code,
        title: item.title,
        departmentId: departments.get(item.department) ?? null,
        jobLevelId: levels.get(item.jobLevel) ?? null,
      });
      positions.set(item.code, view.position.id);
    }
  }

  const locationsService = app.get(WorkLocationsService);
  const locations = new Map(
    (await locationsService.list(companyId, { includeArchived: true, limit: 100 })).data.map(
      (row) => [row.code, row.id],
    ),
  );
  for (const item of structure.locations) {
    if (!locations.has(item.code)) {
      locations.set(item.code, (await locationsService.create(companyId, item)).id);
    }
  }
  return { departments, positions, locations };
}
