// `rig gateway text-bridge`: the reference bridge that texts a person's urgent asks to their phone beside Slack, and
// brings their replies back. The implementation is lazy-loaded so `rig gateway` itself stays light.
import { randomInt } from "node:crypto";
import { Command } from "commander";

/** A one-time join phrase such as "openrig join 4821": crypto-random, `digits` long (4 to 6), no leading zero. */
export function generateJoinPhrase(digits = 4): string {
  if (!Number.isInteger(digits) || digits < 4 || digits > 6) throw new Error("--digits must be 4, 5 or 6");
  return `openrig join ${randomInt(10 ** (digits - 1), 10 ** digits)}`;
}

export function textBridgeCommand(): Command {
  const cmd = new Command("text-bridge").description(
    "The text bridge: a small local program that sends a person's urgent asks to their phone by SMS, beside Slack, and brings their replies back to OpenRig",
  );

  cmd
    .command("run")
    .description(
      "Run the bridge until stopped (Ctrl-C). It listens on loopback for the daemon's texts (point OPENRIG_RELAY_URL at it) and polls the phone hardware for replies. " +
      "The config is a private JSON file (mode 0600; the bridge warns when others can read it): daemonUrl, listen {host, port}, relayEnvFile, people {alias: number}, join {alias, phrase} or null, " +
      "backend {kind: \"glinet\", url, username, passwordFile, bus, pollSeconds}, stateDir. A text the bridge accepted was handed to the phone hardware; that is not proof it arrived",
    )
    .requiredOption("--config <path>", "The bridge's private config file (owner-only, 0600)")
    .action(async (opts: { config: string }) => {
      const { prepareTextBridge } = await import("./bridge.js");
      const prepared = prepareTextBridge(opts.config);
      if (!prepared.ok) {
        console.error(`refused: ${prepared.error}`);
        process.exitCode = 1;
        return;
      }
      for (const warning of prepared.warnings) console.error(`warning: ${warning}`);
      let address: { host: string; port: number };
      try {
        address = await prepared.bridge.start();
      } catch (error) {
        console.error(`refused: the bridge couldn't listen on ${prepared.config.listen.host}:${prepared.config.listen.port} (${(error as Error).message})`);
        process.exitCode = 1;
        return;
      }
      const host = address.host.includes(":") ? `[${address.host}]` : address.host;
      console.log(`text bridge listening on http://${host}:${address.port} for the daemon's texts; reading the ${prepared.config.backend.kind} backend every ${prepared.config.backend.pollSeconds}s. Ctrl-C stops it.`);
      await new Promise<void>((done) => {
        const stop = () => {
          process.off("SIGINT", stop);
          process.off("SIGTERM", stop);
          void prepared.bridge.stop().finally(done);
        };
        process.on("SIGINT", stop);
        process.on("SIGTERM", stop);
      });
      console.log("text bridge stopped");
    });

  cmd
    .command("join-phrase")
    .description(
      "Print a fresh one-time join phrase (such as \"openrig join 4821\") for the setup step. Show it to the person in Slack or the TUI, never by text: " +
      "they text it from their own phone to the bridge's number, which proves the phone is theirs without anyone typing their number. " +
      "With --config and --alias it is also saved in the bridge config; a running bridge picks it up at its next poll",
    )
    .option("--digits <n>", "How many digits (4, 5 or 6)", "4")
    .option("--config <path>", "Save the phrase in this bridge config (replacing any unused one)")
    .option("--alias <alias>", "With --config: the alias the joining phone becomes (the relay binding's handle)")
    .option("--json", "Print { phrase } as JSON")
    .action(async (opts: { digits: string; config?: string; alias?: string; json?: boolean }) => {
      let phrase: string;
      try {
        phrase = generateJoinPhrase(Number(opts.digits));
      } catch (error) {
        console.error(`refused: ${(error as Error).message}`);
        process.exitCode = 1;
        return;
      }
      if (opts.config !== undefined || opts.alias !== undefined) {
        if (!opts.config || !opts.alias) {
          console.error("refused: pass --config and --alias together");
          process.exitCode = 1;
          return;
        }
        const { setJoinPhrase } = await import("./config.js");
        const saved = setJoinPhrase(opts.config, opts.alias, phrase);
        if (!saved.ok) {
          console.error(`refused: ${saved.error}`);
          process.exitCode = 1;
          return;
        }
        for (const warning of saved.warnings) console.error(`warning: ${warning}`);
      }
      console.log(opts.json ? JSON.stringify({ phrase, ...(opts.config ? { savedTo: opts.config, alias: opts.alias } : {}) }) : phrase);
    });

  return cmd;
}
