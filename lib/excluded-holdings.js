// Ids of the user's holdings in excluded or hidden accounts, for leaving their saved
// history out of Overview figures. Throws on a database error so they are never counted.
export async function excludedHoldingIds(supabase, userId) {
  const { data: accounts, error: accountsErr } = await supabase
    .from('accounts')
    .select('id')
    .eq('user_id', userId)
    .or('is_excluded.eq.true,is_hidden.eq.true')
  if (accountsErr) throw accountsErr
  if (accounts.length === 0) return new Set()

  const { data: holdings, error: holdingsErr } = await supabase
    .from('holdings')
    .select('id')
    .in('account_id', accounts.map((a) => a.id))
  if (holdingsErr) throw holdingsErr
  return new Set(holdings.map((h) => h.id))
}
