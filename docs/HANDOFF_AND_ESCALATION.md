# Hand-off notes and stuck-admission alerts

## Hand-off notes (module `shift.handoffNotes`, on by default)

Hospitalists (and directors who carry patients) have a Hand-off screen.

- **My patients.** For each accepted patient: how sick (Stable, Watch
  closely, Unstable), a summary, and what to watch or do. Saving creates a new
  version; the newest is the note.
- **Giving it to someone.** Pick a colleague when saving, or leave it and end
  your shift with a covering provider: every note not yet given to anyone is
  given to them. The receiver gets a live notice and a push that say only
  that notes are waiting.
- **Handed to me.** The receiver reads each note and acknowledges it. The
  writer sees who acknowledged and when.

Only the physician responsible for a patient can write its note: their own
hospitalist, or the colleague covering while that hospitalist is off shift.
Notes are clinical text: they are removed with the patient, reading the screen
writes a PHI-access entry, and audit entries carry ids only. Ending a shift
does not move accepted patients to the covering provider's census.

## Covering an off-shift colleague

While a hospitalist is off shift, the colleague they named as covering (End
shift, or My settings) can, for that hospitalist's accepted patients:

- discharge the patient, and undo it within a day;
- write the hand-off note;
- open the patient's care-team thread.

The covering doctor sees them on Home under "Patients I'm covering" and on the
Hand-off screen; the Patient board says "Off shift · X covering". The patient
stays on the hospitalist's own census. Everything is recorded under the
covering doctor's name, with who they were covering for
(`coveringForUserId` in the audit details). Cover needs a hospitalist or
director account and ends by itself when the hospitalist is back on shift,
names someone else, or the covering account is switched off. A covering doctor
who joined a care-team thread stays in it. Rule: `server/services/cover.ts`.

## Stuck-admission alert (module `routing.escalation`, on by default)

An admission is stuck when it has been declined or left unanswered twice, or
when a decline or lapse leaves nobody being asked. The hospitalist director
and ER director are alerted once per patient, live and by push ("An admission
needs a hospitalist", no patient detail). The Patient board marks the patient
"Needs a hospitalist" and the charge nurse's tracker shows "Directors
alerted". It is audited.

## Everyone at their cap

A cap is the director's decision; routing never raises one. When every
hospitalist on a round-robin shift is full, a round-robin admission is **held**
(`patients.no_room_at`): nobody is asked, the patient stays on the ER's and the
hospital's boards, and the directors get the same alert as above, once. A
director raises a cap or picks someone with Assign; the ER physician can also
pick someone or withdraw. The same happens when a waiting request's doctor goes
off shift and nobody else has room. Held patients are never removed by the
hourly clean-up. Raising a cap does not send the held patient by itself.
With `routing.escalation` off the patient is still held, but no alert goes out
and the ER is told to call the director.
