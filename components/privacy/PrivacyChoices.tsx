'use client';

/**
 * The visitor's own switch for sharing their activity with Google and Meta.
 *
 * What this component will do (Step B1 fills it in): as a `link`, the "Your
 * privacy choices" line in the footer, which opens a small dialog with one
 * switch. As a `panel`, the same switch laid out on the /privacy-choices page.
 * When the browser already sends Global Privacy Control it says the signal is
 * honored. The switch itself is lib/privacy.ts `setOptOut`.
 *
 * Step A (foundation): the props are final. Shows nothing, and is not placed on
 * any page yet.
 */
export default function PrivacyChoices({ variant }: { variant: 'link' | 'panel' }) {
  void variant;
  return null;
}
