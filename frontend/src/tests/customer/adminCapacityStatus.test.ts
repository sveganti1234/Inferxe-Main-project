/** Customer view of admin capacity overrides (migration 048): blocked offers are never deployable and say why. */
import { describe, it, expect } from 'vitest'
import { adminCapacityReason, explainUnavailableOffer, offeringToListingView } from '../../features/customer/data/marketplace'
import type { GpuOffering } from '../../features/customer/data/serviceClients'

const offer = (over: Partial<GpuOffering> = {}): GpuOffering => ({
  gpu_id: 'h100-sxm5', name: 'NVIDIA H100 SXM5', provider_id: 'mock', provider_name: 'Mock Cloud', vram_gb: 80,
  architecture: 'Hopper', hourly_price_inr: 250, pricing_type: 'on_demand', region: 'us-east',
  available_quantity: 4, is_available: true, ...over,
})

describe('admin capacity status on customer offers', () => {
  it('maps paused and maintenance to customer-facing reasons, and nothing otherwise', () => {
    expect(adminCapacityReason(offer({ admin_capacity_status: 'paused' }))).toBe('Paused by admin')
    expect(adminCapacityReason(offer({ admin_capacity_status: 'maintenance' }))).toBe('Under maintenance')
    expect(adminCapacityReason(offer())).toBeNull()
    expect(adminCapacityReason(offer({ admin_capacity_status: null }))).toBeNull()
  })

  it('a blocked offer is shown with its reason and cannot be deployed', () => {
    const paused = offeringToListingView(offer({ admin_capacity_status: 'paused', is_available: false, available_quantity: 0 }))
    expect([paused.status, paused.deployDisabled, paused.unavailableReason]).toEqual(['Paused', true, 'Paused by admin.'])
    const maint = offeringToListingView(offer({ admin_capacity_status: 'maintenance', is_available: false, available_quantity: 0 }))
    expect([maint.status, maint.deployDisabled, maint.unavailableReason]).toEqual(['Maintenance', true, 'Under maintenance.'])
    // Even if a stale response still claimed stock, the admin block wins.
    expect(offeringToListingView(offer({ admin_capacity_status: 'paused' })).deployDisabled).toBe(true)
  })

  it('unblocked offers keep the existing stock wording', () => {
    expect(offeringToListingView(offer()).deployDisabled).toBe(false)
    expect(offeringToListingView(offer({ is_available: false, available_quantity: 0 })).unavailableReason).toBe(
      '0 units currently available on Mock Cloud (us-east).',
    )
  })

  it('the deployment page explains an admin block instead of reporting zero stock', () => {
    const offerings = [offer({ admin_capacity_status: 'maintenance', is_available: false, available_quantity: 0 })]
    expect(explainUnavailableOffer({ gpuId: 'h100-sxm5', provider: 'mock', region: 'us-east' }, offerings, [])).toBe(
      'NVIDIA H100 SXM5 on Mock Cloud (us-east): Under maintenance. It cannot be deployed right now.',
    )
  })
})
