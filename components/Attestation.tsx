'use client'

import { useState } from 'react'
import { ATTESTATION_COPY, type AttestationVariant } from '@/lib/client/attestationCopy'
import { Sheet, Spinner } from './ui'

/** Mentioned's trading integrity confirmation. Boxes always start unticked. */
export function Attestation({ variant, onConfirm, onCancel }: {
  variant: AttestationVariant; onConfirm: () => Promise<string | null>; onCancel: () => void
}) {
  const copy = ATTESTATION_COPY[variant]
  const [ticked, setTicked] = useState(() => copy.checkboxes.map(() => false))
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const ready = ticked.every(Boolean)

  return (
    <Sheet label={copy.title} onClose={onCancel} locked={saving}>
      <h2 className="text-lg font-medium">{copy.title}</h2>
      <p className="mt-1.5 text-sm leading-relaxed">{copy.intro}</p>
      <div className="mt-4 space-y-2">
        {copy.checkboxes.map((text, i) => (
          <label key={i} className="flex cursor-pointer items-start gap-3 well rounded-[14px] p-3.5 text-sm leading-5">
            <input type="checkbox" checked={ticked[i]} disabled={saving} className="mt-px size-5 shrink-0 accent-[#177aeb]"
              onChange={(e) => setTicked(ticked.map((v, j) => (j === i ? e.target.checked : v)))} />
            {text}
          </label>
        ))}
      </div>
      {copy.footer && <p className="mt-3 text-xs leading-relaxed text-second">{copy.footer}</p>}
      {error && <p role="alert" className="mt-3 text-sm text-second">{error}</p>}
      <div className="mt-5 flex gap-2">
        <button onClick={onCancel} disabled={saving} className="pill h-12 flex-1 rounded-[14px] text-sm font-medium text-second">{copy.cancelLabel}</button>
        <button disabled={!ready || saving}
          onClick={async () => {
            setSaving(true)
            setError(null)
            const err = await onConfirm()
            setSaving(false)
            if (err) setError(err)
          }}
          className="flex h-12 flex-[1.4] items-center justify-center gap-2 rounded-full pill-on text-sm font-medium disabled:bg-none disabled:bg-black/[0.06] disabled:text-muted disabled:shadow-none">
          {saving && <Spinner />}{copy.confirmLabel}
        </button>
      </div>
      <a href="https://www.mentioned.market/integrity" target="_blank" rel="noopener noreferrer" className="mt-4 block text-center text-xs text-second underline-offset-2 hover:underline">Integrity rules</a>
    </Sheet>
  )
}
