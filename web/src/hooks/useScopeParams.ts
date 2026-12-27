import { useParams } from 'react-router-dom';

/**
 * The route's parameters, for whatever frames the page: menu, card, trail.
 *
 * `campaigns/new/setup` has no campaign yet. Read as an id, `new` offered the menu of a
 * campaign that does not exist and took the whole page down with it, so the frame stays the
 * server's until there is one.
 */
export function useScopeParams() {
    const params = useParams();
    return params.campaignId === 'new' ? { ...params, campaignId: undefined } : params;
}
