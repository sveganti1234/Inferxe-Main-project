/**
 * Submit Serverless Job Dialog — sends an authenticated inference or workload JSON payload
 * to a customer-owned serverless endpoint via `/api/v1/serverless/jobs`.
 */
import { useEffect, useMemo, useState, type FormEvent } from 'react'
import { AlertTriangle, Send } from 'lucide-react'
import { CustomerApiError } from '../data/http'
import { generateIdempotencyKey, submitServerlessJob, type ServerlessEndpoint, type ServerlessJob } from '../data/serverless'
import { Field, InlineStatus, Select, TextArea } from './controls'
import { Dialog } from './Dialog'
import { Button, Notice } from './primitives'

const DEFAULT_PAYLOAD = JSON.stringify({ prompt: 'Hello from Inferxe' }, null, 2)

export function SubmitServerlessJobDialog({
  open,
  endpoints,
  initialEndpointId = null,
  onClose,
  onSuccess,
}: {
  open: boolean
  endpoints: ServerlessEndpoint[]
  initialEndpointId?: string | null
  onClose: () => void
  onSuccess?: (job: ServerlessJob) => void
}) {
  const submittableEndpoints = useMemo(
    () => endpoints.filter((ep) => ep.supported_actions.includes('submit_job') && ep.status !== 'paused' && ep.status !== 'deleted'),
    [endpoints],
  )

  const [endpointId, setEndpointId] = useState('')
  const [payloadText, setPayloadText] = useState(DEFAULT_PAYLOAD)
  const [syncMode, setSyncMode] = useState(false)
  const [idempotencyKey, setIdempotencyKey] = useState(() => generateIdempotencyKey('job'))
  const [error, setError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)

  useEffect(() => {
    if (!open) return
    const preferred =
      (initialEndpointId && submittableEndpoints.find((ep) => ep.id === initialEndpointId)?.id) ||
      submittableEndpoints[0]?.id ||
      ''
    setEndpointId(preferred)
    setPayloadText(DEFAULT_PAYLOAD)
    setSyncMode(false)
    setIdempotencyKey(generateIdempotencyKey('job'))
    setError(null)
    setSubmitting(false)
  }, [open, initialEndpointId, submittableEndpoints])

  const selectedEndpoint = useMemo(
    () => submittableEndpoints.find((ep) => ep.id === endpointId) ?? null,
    [submittableEndpoints, endpointId],
  )

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault()
    if (submitting) return
    if (!selectedEndpoint) {
      setError('Select an active endpoint supporting serverless job submission.')
      return
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(payloadText)
    } catch {
      setError('Job input payload must be valid JSON.')
      return
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      setError('Job input payload must be a JSON object (e.g. {"prompt": "..."}).')
      return
    }

    setSubmitting(true)
    setError(null)
    try {
      const job = await submitServerlessJob(
        selectedEndpoint.id,
        selectedEndpoint.provider_id,
        parsed as Record<string, unknown>,
        { sync: syncMode, idempotencyKey },
      )
      onSuccess?.(job)
      onClose()
    } catch (err) {
      setError(err instanceof CustomerApiError ? err.message : 'Job submission failed.')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Dialog
      open={open}
      onClose={onClose}
      dismissible={!submitting}
      title="Submit Serverless Job"
      description="Send a real workload input payload to a serverless endpoint and track its execution status."
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={submitting}>
            Cancel
          </Button>
          <Button
            variant="primary"
            type="submit"
            form="cx-submit-serverless-job-form"
            disabled={submitting || !selectedEndpoint}
          >
            <Send size={14} aria-hidden="true" /> {submitting ? 'Submitting…' : 'Submit Job'}
          </Button>
        </>
      }
    >
      <form id="cx-submit-serverless-job-form" className="cx-stack" onSubmit={handleSubmit} noValidate>
        {submittableEndpoints.length === 0 ? (
          <Notice icon={<AlertTriangle size={16} />} tone="warning">
            Job submission is unavailable until a serverless GPU provider and active endpoint are enabled.
          </Notice>
        ) : null}

        <Field label="Target Endpoint">
          {({ inputId }) => (
            <Select
              id={inputId}
              value={endpointId}
              disabled={submitting || submittableEndpoints.length === 0}
              onChange={(e) => {
                setEndpointId(e.target.value)
                setIdempotencyKey(generateIdempotencyKey('job'))
                setError(null)
              }}
            >
              <option value="">
                {submittableEndpoints.length === 0
                  ? 'No active endpoints supporting job submission'
                  : 'Select endpoint…'}
              </option>
              {submittableEndpoints.map((ep) => (
                <option key={ep.id} value={ep.id}>
                  {ep.name} ({ep.provider_name} · {ep.gpu_model})
                </option>
              ))}
            </Select>
          )}
        </Field>

        <Field
          label="Execution Mode"
          hint="Asynchronous queues and returns a job ID immediately; synchronous waits for immediate output."
        >
          {({ inputId }) => (
            <Select
              id={inputId}
              value={syncMode ? 'sync' : 'async'}
              disabled={submitting}
              onChange={(e) => {
                setSyncMode(e.target.value === 'sync')
                setIdempotencyKey(generateIdempotencyKey('job'))
              }}
            >
              <option value="async">Asynchronous queue (/run)</option>
              <option value="sync">Synchronous wait (/runsync)</option>
            </Select>
          )}
        </Field>

        <Field label="JSON Input Payload" hint="Sent as the worker handler input JSON object.">
          {({ inputId }) => (
            <TextArea
              id={inputId}
              rows={6}
              value={payloadText}
              disabled={submitting}
              onChange={(e) => {
                setPayloadText(e.target.value)
                setIdempotencyKey(generateIdempotencyKey('job'))
                setError(null)
              }}
              style={{ fontFamily: 'var(--cx-font-mono)' }}
            />
          )}
        </Field>

        {error ? <InlineStatus tone="error">{error}</InlineStatus> : null}
      </form>
    </Dialog>
  )
}
