// Layout checks that open the bundled app without the desktop mock still
// need the previous demo mix. The live app opens an empty studio.
try { localStorage.setItem('monolith.layoutDemo', '1'); } catch {}
