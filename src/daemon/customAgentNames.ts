// The operator's custom agents as the process tracker needs them: each process
// name → the agent's display name. Main owns `custom-agents.json` (Settings →
// Roles & fan-out → Custom agents); the daemon reads it through main's own
// loader (src/main/worktask/customAgents.ts), so both sides keep and drop the
// same entries. A missing or unreadable file is no custom agents.
//
// A name found here only labels a pane. It never becomes an AgentSlug, so the
// canonical identity, resume, hooks, transcripts and recovery never see it.

import { loadCustomAgentsReport } from '../main/worktask/customAgents';
import { customAgentLabelAllowed, customAgentProcessNames, customAgentStem } from '../shared/customAgents';

/** What the daemon reads off one custom agent's definition. */
export interface CustomAgentSpec {
  /** The display name the pane is labelled with. */
  name: string;
  /** Its window title shows a spinner while it works (the file's `extensions`). */
  titleSpinner: boolean;
  /** Its stem in the file (customAgentStem): what a resume names it by. */
  stem: string;
}

/** How long one read of the file answers: a labelled pane asks on every
 *  activity event, and a Settings save is seen within this. */
const RECHECK_MS = 2_000;

export class CustomAgentNames {
  private built: { report: object; names: ReadonlyMap<string, string>; specs: ReadonlyMap<string, CustomAgentSpec>; at: number } | undefined;

  constructor(
    private readonly dir: string,
    private readonly now: () => number = Date.now,
  ) {}

  /** Process name (customProcessNameForm) → display name. */
  names(): ReadonlyMap<string, string> {
    return this.build().names;
  }

  /** Process name → what its definition says (name, title spinner). */
  specs(): ReadonlyMap<string, CustomAgentSpec> {
    return this.build().specs;
  }

  private build(): { names: ReadonlyMap<string, string>; specs: ReadonlyMap<string, CustomAgentSpec> } {
    if (this.built && this.now() - this.built.at < RECHECK_MS) return this.built;
    // The loader returns the same report object until the file changes.
    const report = loadCustomAgentsReport(this.dir);
    if (this.built?.report === report) {
      this.built.at = this.now();
      return this.built;
    }
    const names = new Map<string, string>();
    const specs = new Map<string, CustomAgentSpec>();
    for (const agent of report.agents) {
      // Named like a registry agent: it launches, but its name never labels a pane.
      if (!customAgentLabelAllowed(agent.name)) continue;
      const stem = customAgentStem(agent);
      const titleSpinner = report.extensions?.[stem]?.titleSpinner === true;
      for (const name of customAgentProcessNames(agent)) {
        names.set(name, agent.name);
        specs.set(name, { name: agent.name, titleSpinner, stem });
      }
    }
    this.built = { report, names, specs, at: this.now() };
    return this.built;
  }
}
