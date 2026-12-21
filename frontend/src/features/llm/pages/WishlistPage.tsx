import { Link } from 'react-router-dom'
import { Heart, Info, TriangleAlert } from 'lucide-react'
import { usePageMeta } from '../../../lib/hooks'
import { Button, ButtonLink, Card, CardHeader, Notice, PageHeader } from '../../customer/ui/primitives'
import { EmptyState } from '../../customer/ui/states'
import { ModelWishlistButton } from '../components/ModelWishlistButton'
import { useLlmWishlist } from '../data/LlmWishlistContext'
import { selectModelRows } from '../data/models'
import { LLM_PATHS } from '../paths'

export default function WishlistPage() {
  usePageMeta('Wishlist · LLM Portal', 'Models you have saved to your LLM wishlist.')
  const { items, loading, error, refresh } = useLlmWishlist()
  const catalogueIds = new Set(selectModelRows().map((model) => model.id))

  return (
    <div className="llm-page">
      <PageHeader title="Your wishlist" description="Models you have saved to your account." />
      {error ? (
        <Notice icon={<TriangleAlert size={17} />}>
          <span>{error}</span>{' '}
          <Button variant="secondary" size="sm" onClick={refresh}>Retry</Button>
        </Notice>
      ) : null}
      {!error && !loading && items.length === 0 ? (
        <Card>
          <EmptyState
            icon={<Heart size={24} />}
            title="Your wishlist is empty"
            body="Save models from the LLM catalog to keep them handy."
            actions={<ButtonLink variant="primary" to={LLM_PATHS.models}>Browse models</ButtonLink>}
          />
        </Card>
      ) : null}
      {loading ? <p className="cx-muted" role="status">Loading your wishlist…</p> : null}
      {!loading && items.length > 0 ? (
        <Card className="llm-wishlist">
          <CardHeader
            title="Saved models"
            description={`${items.length} ${items.length === 1 ? 'model' : 'models'} saved to your account`}
          />
          <div className="llm-wishlist__list" aria-label="Wishlisted models">
            {items.map((item) => {
              const isCatalogueModel = catalogueIds.has(item.modelId)
              return (
                <article className="llm-wishlist__item" key={item.modelId}>
                  <div className="llm-wishlist__details">
                    <strong>{item.modelName}</strong>
                    <span>{item.provider}</span>
                    <small>{item.modelId}</small>
                  </div>
                  <div className="llm-wishlist__actions">
                    {item.playgroundModelId ? (
                      <ButtonLink
                        variant="secondary"
                        size="sm"
                        to={`${LLM_PATHS.playground}?model=${encodeURIComponent(item.playgroundModelId)}`}
                      >
                        Try model
                      </ButtonLink>
                    ) : isCatalogueModel ? (
                      <ButtonLink variant="secondary" size="sm" to={`${LLM_PATHS.models}/${encodeURIComponent(item.modelId)}`}>
                        Details
                      </ButtonLink>
                    ) : (
                      <Link to={LLM_PATHS.models} className="llm-wishlist__browse">Browse catalog</Link>
                    )}
                    <ModelWishlistButton item={item} />
                  </div>
                </article>
              )
            })}
          </div>
        </Card>
      ) : null}
      {!error && !loading ? (
        <p className="cx-muted cx-small"><Info size={14} aria-hidden="true" /> Your wishlist is saved to your account.</p>
      ) : null}
    </div>
  )
}
