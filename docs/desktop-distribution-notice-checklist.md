# Desktop notice verification before distribution

Both expected files must be regular files with byte-for-byte parity to the
same product checkout: legal/DUYA-LICENSE.txt from root LICENSE and
legal/PROVIDER-LOGOS-NOTICE.txt from the checked-in provider-logo attribution.
The logo notice is scoped, not a complete third-party notice inventory.
Preserve existing Electron and Chromium licenses. No new NSIS consent page is
configured; carrying installed notices is independent of installer consent.

For every supported architecture use a clean inspection root. Reject missing,
changed, duplicate or linked target members. Record commit/tree, platform/arch,
outer SHA-256 and each exact member path/SHA-256. Staged checks alone are not
final artifact evidence.

| Format | Expected prefix for both notice members |
| --- | --- |
| DMG | DUYA.app/Contents/Resources/legal/ in the app on the mounted image |
| ZIP | DUYA.app/Contents/Resources/legal/ in archive; same bytes as DMG |
| NSIS | resources/legal/ in disposable native installation; controlled app payload alone is separately labeled |
| DEB | opt/DUYA/resources/legal/ in data.tar (optional ./ prefix) |
| RPM | /opt/DUYA/resources/legal/ in the installed file list/payload |
| AppImage | Excluded from preview; no pass row |
