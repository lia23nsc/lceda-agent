import type { Action, Project, Role } from '../../src/agent/workflow-state.ts';

export const projectFixture: Project = {
  projectId: 'fixture-project',
  sessionId: 'fixture-session',
  schematicUuid: 'fixture-schematic',
  pageUuid: 'fixture-page',
};

const placementData = {
  usb: {
    lcsc: 'C456012',
    deviceName: 'USB-C receptacle',
    componentId: 'component-usb',
    designator: 'J1',
    pins: [
      { number: 'A9', name: 'VBUS' },
      { number: 'B9', name: 'VBUS' },
      { number: 'A12', name: 'GND' },
      { number: 'B12', name: 'GND' },
      { number: 'A5', name: 'CC1' },
      { number: 'B5', name: 'CC2' },
    ],
  },
  cc1: {
    lcsc: 'C269716',
    deviceName: '5.1k resistor',
    componentId: 'component-cc1',
    designator: 'R1',
    pins: [
      { number: '1', name: '1' },
      { number: '2', name: '2' },
    ],
  },
  cc2: {
    lcsc: 'C269716',
    deviceName: '5.1k resistor',
    componentId: 'component-cc2',
    designator: 'R2',
    pins: [
      { number: '1', name: '1' },
      { number: '2', name: '2' },
    ],
  },
  output: {
    lcsc: 'C124375',
    deviceName: '2P header',
    componentId: 'component-output',
    designator: 'P1',
    pins: [
      { number: '1', name: '1' },
      { number: '2', name: '2' },
    ],
  },
} satisfies Partial<Record<Role, Record<string, unknown>>>;

export const fixtureNets = [
  { name: 'VBUS_5V', pins: ['J1.A9', 'J1.B9', 'P1.1'] },
  { name: 'GND', pins: ['J1.A12', 'J1.B12', 'P1.2', 'R1.2', 'R2.2'] },
  { name: 'CC1', pins: ['J1.A5', 'R1.1'] },
  { name: 'CC2', pins: ['J1.B5', 'R2.1'] },
];

export const fixtureFabFiles = [
  { kind: 'gerber' as const, path: 'build/fab/board.zip', bytes: 100 },
  { kind: 'bom' as const, path: 'build/fab/bom.xlsx', bytes: 80 },
  { kind: 'pickplace' as const, path: 'build/fab/pick-and-place.csv', bytes: 60 },
];

const placed = [
  { des: 'J1', x: 200, y: -200 },
  { des: 'R1', x: 400, y: -200 },
  { des: 'R2', x: 600, y: -200 },
  { des: 'P1', x: 800, y: -200 },
];

export type FixtureStep = {
  action: Action;
  data: Record<string, unknown>;
  project?: Project;
};

export const fixtureSteps: FixtureStep[] = [
  {
    action: { stage: 'PROJECT', tool: 'eda_project', input: { fresh: true } },
    data: {
      isolated: true,
      reused: false,
      projectId: projectFixture.projectId,
      sessionId: projectFixture.sessionId,
    },
    project: projectFixture,
  },
  {
    action: { stage: 'SEARCH', tool: 'eda_search', input: { keyword: 'C456012 C269716 C124375' } },
    data: {
      devices: [{ lcsc: 'C456012' }, { lcsc: 'C269716' }, { lcsc: 'C124375' }],
    },
  },
  {
    action: {
      stage: 'FOOTPRINT',
      tool: 'eda_check_footprint',
      input: { lcscs: ['C456012', 'C269716', 'C124375'] },
    },
    data: {
      checked: 3,
      usable: ['C456012', 'C269716', 'C124375'],
      blocked: [],
      errors: [],
    },
  },
  ...(['usb', 'cc1', 'cc2', 'output'] as const).map((role): FixtureStep => ({
    action: {
      stage: 'PLACE',
      tool: 'eda_place',
      role,
      input: {
        lcsc: placementData[role].lcsc,
        designator: placementData[role].designator,
      },
    },
    data: structuredClone(placementData[role]),
  })),
  {
    action: {
      stage: 'WIRE',
      tool: 'eda_wiring',
      input: { nets: structuredClone(fixtureNets), powerSymbols: true },
    },
    data: {
      wiringVerified: true,
      issues: [],
      unresolved: [],
      singlePinNets: [],
      wires: 12,
      nets: fixtureNets.map((net) => net.name),
    },
  },
  {
    action: { stage: 'SCH_REVIEW', tool: 'eda_review', input: { scope: 'sch' } },
    data: {
      scope: 'sch',
      verdict: 'pass',
      mustFix: [],
      blocked: [],
      schematic: {
        components: 4,
        nets: 4,
        pins: 12,
        erc: { errors: 0, warnings: 0, issues: [] },
        singlePinNets: [],
      },
    },
  },
  {
    action: { stage: 'SYNC', tool: 'eda_pcb_sync', input: { resetTraces: true } },
    data: {
      netSource: 'official',
      pcbUuid: 'fixture-pcb',
      after: 4,
      designators: ['J1', 'R1', 'R2', 'P1'],
      pcbNets: ['VBUS_5V', 'GND', 'CC1', 'CC2'],
    },
  },
  {
    action: { stage: 'OUTLINE', tool: 'eda_pcb_outline', input: { width: 1150, height: 1100 } },
    data: { layer11Count: 1, width: 1150, height: 1100 },
  },
  {
    action: {
      stage: 'LAYOUT',
      tool: 'eda_pcb_layout',
      input: { engine: 'cluster', gap: 120 },
    },
    data: { engine: 'cluster', components: 4, placed },
  },
  {
    action: {
      stage: 'ROUTE',
      tool: 'eda_pcb_route',
      input: { engine: 'official', rulesPreset: 'fine', skipNets: [], straightExits:true },
    },
    data: { engine: 'official', jobState: 'completed', ratlinesAfter: 0, complete: true, padExits:{checked:16,unknown:0,diagonal:[]} },
  },
  {
    action: { stage: 'PCB_REVIEW', tool: 'eda_review', input: { scope: 'pcb' } },
    data: {
      scope: 'pcb',
      verdict: 'pass',
      mustFix: [],
      blocked: [],
      pcb: {
        hasOutline: true,
        drc: { source: 'official', errors: 0, issues: [] },
      },
    },
  },
  {
    action: { stage: 'FAB', tool: 'eda_fab', input: {} },
    data: {
      gate: { ok: true },
      files: structuredClone(fixtureFabFiles),
      pcbContent: { components: 4, hasOutline: true },
    },
  },
  {
    action: { stage: 'VERIFY', tool: 'local_verify', input: {} },
    data: {
      files: fixtureFabFiles.map((file, index) => ({
        ...file,
        sha256: String(index + 1).repeat(64),
      })),
    },
  },
];
