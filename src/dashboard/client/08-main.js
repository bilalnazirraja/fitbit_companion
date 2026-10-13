// Start-up: draw the page, then show any message the server passed along (e.g. after connecting Google).
render();
if (S.flash) snack(S.flash, { long: true });
// Back/Forward can bring back a copy kept from before signing in or out: ask the server again.
addEventListener("pageshow", (e) => {
  if (e.persisted) location.reload();
});
// One-off messages in the address (?flash, ?welcome) are dropped, so a reload doesn't repeat them.
{
  const url = new URL(location.href);
  if (url.searchParams.has("flash") || url.searchParams.has("welcome")) {
    url.searchParams.delete("flash");
    url.searchParams.delete("welcome");
    history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
  }
}
