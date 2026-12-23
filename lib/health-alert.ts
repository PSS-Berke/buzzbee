import 'server-only';

// The daily "tracking needs a look" email.
//
// What this module will do (Step C8 fills it in): once a day on the live site,
// read the log of sends to Google and Meta. If a platform failed or timed out
// three or more times in the last 24 hours, or bookings came in over the last 48
// hours and none reached a platform that is switched on, email the people on the
// notification list. Nothing to report means no email.
//
// Step A (foundation): the signature is final. Nothing is checked and nothing is
// sent yet.

/** Check the send log and email the team if something is wrong. Never throws. Placeholder until Step C8. */
export async function sendTrackingAlert(): Promise<void> {}
