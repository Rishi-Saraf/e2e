/**
 * Every intake the suite reads the pages through. The first is the reference:
 * its semantics are the golden files, and every other intake is listed by how
 * it differs from them. A new engine is one more entry.
 */

import { electronIntake } from './electron-intake.ts';
import type { Intake } from './intake.ts';
import { webIntake } from './web-intake.ts';

export const INTAKES: readonly [Intake, ...Intake[]] = [webIntake, electronIntake];
