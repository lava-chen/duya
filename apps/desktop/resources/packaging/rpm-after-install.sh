#!/bin/sh
# The historical RPM's postun runs after the new postinstall and removes the
# same launcher/alternative. Complete installation in posttrans instead,
# once every old package's removal script has finished.
:
