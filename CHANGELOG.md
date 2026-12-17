# Changelog

## [0.2.0](https://github.com/dimbrici/pi-amnesia/compare/v0.1.0...v0.2.0) (2026-12-17)


### ⚠ BREAKING CHANGES

* rename om.* ledger prefix and branding to amnesia ([#17](https://github.com/dimbrici/pi-amnesia/issues/17))

### Features

* **m1:** add reflection supersession, dated reflections, lookup, and correction gate ([#18](https://github.com/dimbrici/pi-amnesia/issues/18)) ([c84bf72](https://github.com/dimbrici/pi-amnesia/commit/c84bf726eb46c70e22de4dff42aa3bcd3c198884))
* **memory:** prune covered observations in the reflector ([#23](https://github.com/dimbrici/pi-amnesia/issues/23)) ([a6d3981](https://github.com/dimbrici/pi-amnesia/commit/a6d3981e53ed16d7ca365558d028b89ca5ebdfa5))
* **memory:** search original session text with recall ([#26](https://github.com/dimbrici/pi-amnesia/issues/26)) ([f73eaf4](https://github.com/dimbrici/pi-amnesia/commit/f73eaf4deaceb691c8c4c58ae679ef25b5dcf135))
* **working-context:** add working-context blocks and curator ([#19](https://github.com/dimbrici/pi-amnesia/issues/19)) ([f6d74f9](https://github.com/dimbrici/pi-amnesia/commit/f6d74f932a841905e88dfb04f35c392df770ea84))


### Bug Fixes

* **memory:** stop background work after session teardown ([#24](https://github.com/dimbrici/pi-amnesia/issues/24)) ([acfa6df](https://github.com/dimbrici/pi-amnesia/commit/acfa6df11214456939119d9f750ed14b1029c356))
* stop compaction from losing unobserved memory ([#8](https://github.com/dimbrici/pi-amnesia/issues/8)) ([f994a89](https://github.com/dimbrici/pi-amnesia/commit/f994a89fa7cff26e40bd007f12637d647223d9f5))


### Code Refactoring

* rename om.* ledger prefix and branding to amnesia ([#17](https://github.com/dimbrici/pi-amnesia/issues/17)) ([e489e49](https://github.com/dimbrici/pi-amnesia/commit/e489e49b2560180680e69251ed3988adfe82f80a))
