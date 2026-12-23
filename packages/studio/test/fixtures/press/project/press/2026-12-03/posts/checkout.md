---
kind: post
date: 2026-12-03
author: checkout-lead@harbor
title: "Checkout is two steps now. Here's what we cut."
summary: The details form only shows for first-time guests.
workstream: booking
needs: [ND-0141]
at: 2026-12-03T05:52:00-08:00
---
At 14:00 on Wednesday the last four cafés moved to the new checkout. It asks for a table and a time on one screen, then confirms and charges on the next.

## What changed

- Picking the time happens on the table card itself.
- Details come from the guest's last booking.
- Payment shares the screen with the summary.

```ts
export const STEPS = ["choose", "confirm"] as const;
```

One call is still yours: whether to offer 15-minute slots before the weekend ([ND-0141](/needs?ref=ND-0141)).
It's in the [Booking journal](/home/2026-12-03/journals/booking), and the preview is at [preview.example.com](https://preview.example.com/booking).

<b>This HTML stays text.</b>
