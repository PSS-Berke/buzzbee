// The line each quiz result shows above the bed's name. There is one copy, in
// this file, and the file loads nothing. The quiz's result screen reads it
// (lib/quiz-logic.ts passes the list on under the same name), and so does the
// "your match" email (lib/lead-shapes.ts `quizMatch`), so what arrives in the
// inbox says what the screen said.
//
// Why it is not inside lib/quiz-logic.ts: that file also holds the small
// drawings the quiz puts on its answers. The route that takes a signup needs
// seven lines of text, and would load the drawing code along with them.

// A type only, so nothing of the quiz is loaded here.
import type { RecommendedProduct } from './quiz-logic';

/** A record of every bed the quiz can recommend, so a bed added without its line stops the build. */
export const QUIZ_HEADLINES: Readonly<Record<RecommendedProduct, string>> = {
  nod: 'Simple Comfort, Exceptional Value',
  slumber: 'Relief and Recovery While You Sleep',
  dream: 'Cool, Comfortable Sleep Awaits',
  'studio-10': 'Clean Design, Smart Value',
  'studio-12': 'Undisturbed Sleep by Design',
  'studio-hybrid': 'Balanced Hybrid Comfort',
  'studio-hybrid-firm': 'Firm Support, Hybrid Performance',
};
