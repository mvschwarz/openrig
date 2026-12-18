// Every case the suite runs, in run order: the first cases (s2.mjs), then D04's footer variants (d04.mjs), then issue #3076's late-gap cells (r3076.mjs), then dialogs (s3.mjs), then every typing-guard mode (d18.mjs), then managed compaction followed by a restore (d12.mjs), then 0.7.19 D5's C7 entries (c7-0719.mjs).

import { CASES as FIRST } from "./s2.mts";
import { CASES as FOOTER } from "./d04.mts";
import { CASES as GAP3076 } from "./r3076.mts";
import { CASES as DIALOGS } from "./s3.mts";
import { CASES as GUARDS } from "./d18.mts";
import { CASES as COMPACTION } from "./d12.mts";
import { CASES as C7_0719 } from "./c7-0719.mts";

import type { caseContext } from "../harness/case-context.mts";

export type DeliveryCase = {
  id: string; title: string; programs: string[]; notRun?: string;
  claudeSettings?: object;
  claudeEnv?: (url: string, paths: { home: string }) => Record<string, string | null>;
  script(kind: string): object;
  run(ctx: ReturnType<typeof caseContext>): Promise<void>;
};

export const CASES: DeliveryCase[] = [...FIRST, ...FOOTER, ...GAP3076, ...DIALOGS, ...GUARDS, ...COMPACTION, ...C7_0719];
