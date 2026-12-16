# bump-sw.py — no longer needed.
#
# The service worker's cache name now comes from a ?v=<server start time> query
# on its registration URL (see app/player.js and scripts/server.py), so nothing
# is rewritten at launch. This stub only exists so older launcher scripts that
# still call it keep working; it is safe to delete once they are updated.
