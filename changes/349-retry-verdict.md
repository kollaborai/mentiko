# Failed runs can be resumed

When a run is resumed after an agent's quality gate rejected its summary, the new attempt no longer inherits the rejected attempt's summary or completion event. The old files are kept beside the new ones, with `before` in the name, as evidence. Resume also closes an attempt the failed run left open, which previously stopped the agent from starting again.
