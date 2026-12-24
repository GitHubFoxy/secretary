import { localProcedure } from './procedure-local';
import { claudeTurn } from './claude';
import { codexTurn } from './codex';
import { agyTurn, opencodeTurn } from './opencode';
import type { Harness } from './harnesses';
import type { Turn } from './harness';

export const adapters: Record<Harness, Turn> = { claude: claudeTurn, codex: codexTurn, opencode: opencodeTurn, agy: agyTurn };

const local = localProcedure(process.env.SECRETARY_PROCEDURE_PORT);
if (local) {
  codexTurn.isolatedProcedure = local;
  claudeTurn.isolatedProcedure ??= local;
}
