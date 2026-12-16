// Generated from sequencer.mts by npm run generate:script-entries.
import { realpathSync } from "node:fs";
import { BaseSequencer } from "vitest/node";
import { shardCount } from "./model.mjs";
import { coordinates, inventoryOf, loadPlan, requirePilot, validatePlan } from "./pilot-contract.mjs";
// Leave native sorting / groupOrder and all test-runner settings untouched.
export class PilotSequencer extends BaseSequencer {
    async shard(specs) {
        const ids = coordinates(process.env);
        const plan = loadPlan(process.env.PILOT_PLAN_PATH, process.env.PILOT_PLAN_SHA256, ids);
        const { index, count } = this.ctx.config.shard;
        requirePilot(plan.effective === "weighted" && count === shardCount && Number.isInteger(index) && index >= 1 && index <= count, "weighted config requires a bound weighted six-shard plan");
        const root = realpathSync(this.ctx.config.root);
        const rows = specs.map((s) => ({ file: s.moduleId, projectName: s.project.name }));
        validatePlan(plan, ids, inventoryOf(rows, root));
        const wanted = new Set(plan.shards[index - 1].map((file) => `${root}/${file}`));
        return specs.filter((s) => wanted.has(s.moduleId));
    }
}
