# Change Log - @itwin/map-layers-formats

This log was last generated on Thu, 10 Dec 2026 12:15:42 GMT and should not be manually modified.

## 5.16.1
Thu, 10 Dec 2026 12:15:42 GMT

_Version update only_

## 5.16.0
Thu, 03 Dec 2026 12:54:42 GMT

### Updates

- Upgrade google-protobuf to 4.0.3 to fix CVE-2026-89418 (unbounded recursion when decoding PBF responses).
- OGC API Features validation and ArcGIS Feature requests now honor the map-layer fetch handlers registered via MapLayerFormatRegistry.addMapLayerFetchHandler (custom authentication headers/query parameters, transparent retries); ArcGIS Feature extent requests bypass their URL-keyed cache while a handler is registered.
- MapFeatureInfoTool identifies features inside polygons with a transparent fill.

## 5.15.2
Tue, 24 Nov 2026 18:00:26 GMT

_Version update only_

## 5.15.1
Mon, 09 Nov 2026 16:52:11 GMT

_Version update only_

## 5.15.0
Thu, 05 Nov 2026 17:47:37 GMT

### Updates

- Upgrade google-protobuf to 4.0.3 to fix CVE-2026-89418 (unbounded recursion when decoding PBF responses).

## 5.14.6
Wed, 04 Nov 2026 17:35:14 GMT

### Updates

- Upgrade google-protobuf to 4.0.3 to fix CVE-2026-89418 (unbounded recursion when decoding PBF responses).

## 5.14.5
Tue, 27 Oct 2026 12:19:48 GMT

_Version update only_

## 5.14.4
Fri, 23 Oct 2026 19:58:24 GMT

_Version update only_

## 5.14.3
Mon, 12 Oct 2026 17:37:54 GMT

_Version update only_

## 5.14.2
Tue, 06 Oct 2026 19:48:29 GMT

_Version update only_

## 5.14.1
Tue, 06 Oct 2026 14:00:55 GMT

_Version update only_

## 5.14.0
Fri, 02 Oct 2026 14:55:04 GMT

_Version update only_

## 5.13.7
Thu, 01 Oct 2026 15:15:30 GMT

_Version update only_

## 5.13.6
Fri, 25 Sep 2026 22:27:22 GMT

_Version update only_

## 5.13.5
Tue, 22 Sep 2026 22:38:08 GMT

_Version update only_

## 5.13.4
Fri, 18 Sep 2026 15:11:19 GMT

_Version update only_

## 5.13.3
Tue, 15 Sep 2026 20:25:28 GMT

_Version update only_

## 5.13.2
Mon, 14 Sep 2026 20:22:20 GMT

_Version update only_

## 5.13.1
Tue, 08 Sep 2026 18:43:29 GMT

_Version update only_

## 5.13.0
Thu, 03 Sep 2026 18:49:56 GMT

### Updates

- Google Maps attribution text is rendered as plain text instead of HTML. OGC API Features source validation now honors the opt-in map-layer credential origin restriction.

## 5.12.5
Tue, 25 Aug 2026 21:22:08 GMT

_Version update only_

## 5.12.4
Tue, 18 Aug 2026 15:45:35 GMT

_Version update only_

## 5.12.3
Mon, 17 Aug 2026 11:29:39 GMT

_Version update only_

## 5.12.2
Mon, 10 Aug 2026 20:38:45 GMT

_Version update only_

## 5.12.1
Mon, 10 Aug 2026 19:07:26 GMT

_Version update only_

## 5.12.0
Mon, 03 Aug 2026 12:25:50 GMT

_Version update only_

## 5.11.4
Tue, 25 Aug 2026 19:54:22 GMT

_Version update only_

## 5.11.3
Wed, 15 Jul 2026 19:40:44 GMT

_Version update only_

## 5.11.2
Fri, 10 Jul 2026 12:20:31 GMT

_Version update only_

## 5.11.1
Wed, 08 Jul 2026 19:03:46 GMT

_Version update only_

## 5.11.0
Fri, 03 Jul 2026 13:05:21 GMT

### Updates

- Add Azure Maps basemap support and Azure-specific helper APIs to @itwin/map-layers-formats.

## 5.10.3
Tue, 16 Jun 2026 12:58:32 GMT

_Version update only_

## 5.10.2
Thu, 11 Jun 2026 21:09:38 GMT

_Version update only_

## 5.10.1
Mon, 08 Jun 2026 18:45:58 GMT

_Version update only_

## 5.10.0
Wed, 03 Jun 2026 20:19:47 GMT

_Version update only_

## 5.9.5
Mon, 01 Jun 2026 17:34:00 GMT

_Version update only_

## 5.9.4
Tue, 19 May 2026 19:45:27 GMT

_Version update only_

## 5.9.3
Fri, 15 May 2026 11:25:54 GMT

_Version update only_

## 5.9.2
Fri, 08 May 2026 20:36:41 GMT

_Version update only_

## 5.9.1
Tue, 05 May 2026 17:43:30 GMT

_Version update only_

## 5.9.0
Mon, 04 May 2026 16:32:08 GMT

_Version update only_

## 5.8.5
Thu, 14 May 2026 19:12:21 GMT

_Version update only_

## 5.8.4
Thu, 23 Apr 2026 18:05:14 GMT

_Version update only_

## 5.8.3
Thu, 23 Apr 2026 14:52:42 GMT

_Version update only_

## 5.8.2
Thu, 16 Apr 2026 11:05:01 GMT

_Version update only_

## 5.8.1
Fri, 10 Apr 2026 13:02:00 GMT

_Version update only_

## 5.8.0
Thu, 02 Apr 2026 18:19:33 GMT

_Version update only_

## 5.7.3
Tue, 24 Mar 2026 14:29:17 GMT

_Version update only_

## 5.7.2
Thu, 12 Mar 2026 14:12:44 GMT

_Version update only_

## 5.7.1
Mon, 09 Mar 2026 14:41:48 GMT

_Version update only_

## 5.7.0
Tue, 03 Mar 2026 18:21:20 GMT

_Version update only_

## 5.6.3
Mon, 09 Mar 2026 22:09:11 GMT

_Version update only_

## 5.6.2
Thu, 26 Feb 2026 22:14:46 GMT

_Version update only_

## 5.6.1
Fri, 13 Feb 2026 17:11:47 GMT

_Version update only_

## 5.6.0
Thu, 05 Feb 2026 16:12:37 GMT

_Version update only_

## 5.5.2
Thu, 22 Jan 2026 16:16:54 GMT

_Version update only_

## 5.5.1
Wed, 14 Jan 2026 17:52:53 GMT

_Version update only_

## 5.5.0
Mon, 05 Jan 2026 17:05:53 GMT

_Version update only_

## 5.4.2
Fri, 12 Dec 2025 14:40:14 GMT

_Version update only_

## 5.4.1
Thu, 11 Dec 2025 21:29:32 GMT

_Version update only_

## 5.4.0
Tue, 02 Dec 2025 21:22:25 GMT

_Version update only_

## 5.3.4
Fri, 12 Dec 2025 20:11:41 GMT

_Version update only_

## 5.3.3
Thu, 20 Nov 2025 22:30:37 GMT

_Version update only_

## 5.3.2
Thu, 13 Nov 2025 23:23:24 GMT

_Version update only_

## 5.3.1
Thu, 06 Nov 2025 20:29:07 GMT

_Version update only_

## 5.3.0
Mon, 03 Nov 2025 19:02:35 GMT

_Version update only_

## 5.2.6
Thu, 13 Nov 2025 21:13:51 GMT

_Version update only_

## 5.2.5
Thu, 13 Nov 2025 07:45:15 GMT

_Version update only_

## 5.2.4
Fri, 24 Oct 2025 16:20:38 GMT

_Version update only_

## 5.2.3
Thu, 16 Oct 2025 23:00:31 GMT

_Version update only_

## 5.2.2
Fri, 10 Oct 2025 14:49:15 GMT

_Version update only_

## 5.2.1
Thu, 09 Oct 2025 17:10:26 GMT

_Version update only_

## 5.2.0
Wed, 01 Oct 2025 20:22:54 GMT

### Updates

- Update Google Maps attribution

## 5.1.9
Wed, 24 Sep 2025 17:38:08 GMT

_Version update only_

## 5.1.8
Wed, 17 Sep 2025 17:17:16 GMT

### Updates

- Update Google Maps attribution

## 5.1.7
Tue, 09 Sep 2025 19:28:04 GMT

_Version update only_

## 5.1.6
Mon, 08 Sep 2025 13:53:47 GMT

_Version update only_

## 5.1.5
Thu, 04 Sep 2025 13:51:09 GMT

_Version update only_

## 5.1.4
Fri, 22 Aug 2025 14:22:33 GMT

_Version update only_

## 5.1.3
Wed, 20 Aug 2025 13:57:10 GMT

_Version update only_

## 5.1.2
Thu, 14 Aug 2025 19:38:08 GMT

_Version update only_

## 5.1.1
Fri, 08 Aug 2025 18:06:10 GMT

_Version update only_

## 5.1.0
Fri, 08 Aug 2025 12:51:53 GMT

### Updates

- Bug fix: Google Maps would only use the supplied session manager if an API key was also configured.
- Exposed some missing Google maps sessions structures.
- Revisted the Google Maps 2D tiles support to allow a custom session manager to be passed.
- `package.json` added to exports map

## 5.0.5
Wed, 06 Aug 2025 15:34:16 GMT

_Version update only_

## 5.0.4
Wed, 16 Jul 2025 14:59:59 GMT

_Version update only_

## 5.0.3
Fri, 11 Jul 2025 00:56:56 GMT

### Updates

- `package.json` added to exports map

## 5.0.2
Thu, 26 Jun 2025 22:16:01 GMT

_Version update only_

## 5.0.1
Tue, 17 Jun 2025 18:33:52 GMT

_Version update only_

## 5.0.0
Fri, 13 Jun 2025 20:25:38 GMT

### Updates

- Bug fix: Google Maps would only use the supplied session manager if an API key was also configured.
- Exposed some missing Google maps sessions structures.
- Added Google Maps 2D tiles support.
- Revisted the Google Maps 2D tiles support to allow a custom session manager to be passed.
- Upgrade compile target to ES2023 and module to ES2022
- change map-layers-formats to pure esm

## 4.11.7
Thu, 13 Nov 2025 20:49:33 GMT

_Version update only_

## 4.11.6
Mon, 16 Jun 2025 15:00:15 GMT

_Version update only_

## 4.11.5
Fri, 06 Jun 2025 13:41:18 GMT

_Version update only_

## 4.11.4
Tue, 03 Jun 2025 16:15:19 GMT

_Version update only_

## 4.11.3
Wed, 28 May 2025 13:56:23 GMT

_Version update only_

## 4.11.2
Tue, 20 May 2025 20:14:46 GMT

_Version update only_

## 4.11.1
Wed, 30 Apr 2025 13:13:21 GMT

_Version update only_

## 4.11.0
Wed, 16 Apr 2025 15:50:28 GMT

_Version update only_

## 4.10.13
Thu, 10 Apr 2025 17:47:21 GMT

_Version update only_

## 4.10.12
Wed, 02 Apr 2025 19:35:47 GMT

_Version update only_

## 4.10.11
Wed, 19 Mar 2025 15:30:39 GMT

_Version update only_

## 4.10.10
Tue, 11 Mar 2025 15:25:11 GMT

_Version update only_

## 4.10.9
Tue, 11 Mar 2025 05:17:33 GMT

_Version update only_

## 4.10.8
Thu, 06 Mar 2025 14:13:37 GMT

_Version update only_

## 4.10.7
Tue, 18 Feb 2025 17:27:03 GMT

_Version update only_

## 4.10.6
Fri, 24 Jan 2025 08:02:40 GMT

_Version update only_

## 4.10.5
Tue, 21 Jan 2025 21:56:45 GMT

_Version update only_

## 4.10.4
Mon, 13 Jan 2025 14:06:43 GMT

_Version update only_

## 4.10.3
Mon, 06 Jan 2025 14:00:13 GMT

_Version update only_

## 4.10.2
Thu, 21 Nov 2024 15:22:20 GMT

_Version update only_

## 4.10.1
Thu, 14 Nov 2024 18:11:00 GMT

_Version update only_

## 4.10.0
Wed, 13 Nov 2024 15:23:39 GMT

### Updates

- Fix ArcGIS Feature request failures on specific server

## 4.9.7
Wed, 06 Nov 2024 19:23:04 GMT

_Version update only_

## 4.9.6
Tue, 05 Nov 2024 15:22:46 GMT

### Updates

- Fix ArcGIS Feature request failures on specific server

## 4.9.5
Tue, 22 Oct 2024 20:01:40 GMT

_Version update only_

## 4.9.4
Wed, 09 Oct 2024 20:22:04 GMT

_Version update only_

## 4.9.3
Thu, 03 Oct 2024 19:15:45 GMT

_Version update only_

## 4.9.2
Wed, 02 Oct 2024 15:14:43 GMT

_Version update only_

## 4.9.1
Wed, 25 Sep 2024 20:10:58 GMT

_Version update only_

## 4.9.0
Mon, 23 Sep 2024 13:44:01 GMT

_Version update only_

## 4.8.7
Fri, 13 Sep 2024 15:11:17 GMT

_Version update only_

## 4.8.6
Fri, 06 Sep 2024 05:06:49 GMT

_Version update only_

## 4.8.5
Wed, 28 Aug 2024 17:27:23 GMT

_Version update only_

## 4.8.4
Thu, 22 Aug 2024 17:37:06 GMT

_Version update only_

## 4.8.3
Fri, 16 Aug 2024 18:18:14 GMT

_Version update only_

## 4.8.2
Thu, 15 Aug 2024 15:33:49 GMT

_Version update only_

## 4.8.1
Mon, 12 Aug 2024 14:05:54 GMT

_Version update only_

## 4.8.0
Thu, 08 Aug 2024 16:15:38 GMT

### Updates

- Fix missing login dialog for some ArcGIS services

## 4.7.8
Wed, 31 Jul 2024 13:38:04 GMT

_Version update only_

## 4.7.7
Fri, 19 Jul 2024 14:52:42 GMT

_Version update only_

## 4.7.6
Fri, 12 Jul 2024 14:42:56 GMT

### Updates

- Fix missing login dialog for some ArcGIS services

## 4.7.5
Thu, 11 Jul 2024 15:24:55 GMT

_Version update only_

## 4.7.4
Mon, 01 Jul 2024 14:06:24 GMT

_Version update only_

## 4.7.3
Thu, 27 Jun 2024 21:09:02 GMT

_Version update only_

## 4.7.2
Sat, 22 Jun 2024 01:09:54 GMT

_Version update only_

## 4.7.1
Thu, 13 Jun 2024 22:47:32 GMT

_Version update only_

## 4.7.0
Wed, 12 Jun 2024 18:02:16 GMT

### Updates

- Improved MapFeatureInfo decorator to display properly highlight geometries when terrain is enabled.

## 4.6.2
Sat, 08 Jun 2024 00:50:25 GMT

_Version update only_

## 4.6.1
Wed, 29 May 2024 14:35:17 GMT

_Version update only_

## 4.6.0
Mon, 13 May 2024 20:32:51 GMT

### Updates

- Improved MapFeatureInfo decorator to display properly highlight geometries when terrain is enabled.
- Added tool assistance instructions to `MapFeatureInfo` tool, also updated icons 
- Added support for OGC Features map layers.

## 4.5.2
Tue, 16 Apr 2024 14:46:22 GMT

### Updates

- Added tool assistance instructions to `MapFeatureInfo` tool, also updated icons 

## 4.5.1
Wed, 03 Apr 2024 18:26:59 GMT

_Version update only_

## 4.5.0
Tue, 02 Apr 2024 19:06:00 GMT

### Updates

- Added support for ArcGIS class breaks symbology.
- Fix an issue where the background map would become blank after adding a new map layer

## 4.4.9
Mon, 15 Apr 2024 20:29:22 GMT

_Version update only_

## 4.4.8
Mon, 25 Mar 2024 22:22:26 GMT

_Version update only_

## 4.4.7
Fri, 15 Mar 2024 19:15:14 GMT

_Version update only_

## 4.4.6
Fri, 08 Mar 2024 15:57:12 GMT

_Version update only_

## 4.4.5
Tue, 05 Mar 2024 20:37:18 GMT

_Version update only_

## 4.4.4
Fri, 01 Mar 2024 18:21:01 GMT

_Version update only_

## 4.4.3
Fri, 23 Feb 2024 21:26:07 GMT

_Version update only_

## 4.4.2
Fri, 16 Feb 2024 14:22:01 GMT

_Version update only_

## 4.4.1
Fri, 16 Feb 2024 14:17:48 GMT

_Version update only_

## 4.4.0
Mon, 12 Feb 2024 18:15:58 GMT

### Updates

- Improve documentation
- Custom query parameters can now be configured on map layers objects.
- Improved MapFeatureInfo display of decorations outside of project extent.
- Added missing `@itwin/core-frontend` peer dependency

## 4.3.5
Mon, 25 Mar 2024 16:54:37 GMT

_Version update only_

## 4.3.4
Fri, 22 Mar 2024 13:30:31 GMT

_Version update only_

## 4.3.3
Wed, 03 Jan 2024 19:28:38 GMT

_Version update only_

## 4.3.2
Thu, 14 Dec 2023 20:23:02 GMT

_Version update only_

## 4.3.1
Wed, 13 Dec 2023 17:25:55 GMT

_Version update only_

## 4.3.0
Thu, 07 Dec 2023 17:43:09 GMT

### Updates

- Improve documentation
- Custom query parameters can now be configured on map layers objects.
- Improved MapFeatureInfo display of decorations outside of project extent.
- Added missing `@itwin/core-frontend` peer dependency

## 4.2.4
Mon, 20 Nov 2023 16:14:45 GMT

_Version update only_

## 4.2.3
Mon, 06 Nov 2023 14:01:52 GMT

_Version update only_

## 4.2.2
Thu, 02 Nov 2023 15:36:21 GMT

_Version update only_

## 4.2.1
Tue, 24 Oct 2023 15:09:13 GMT

_Version update only_

## 4.2.0
Tue, 17 Oct 2023 15:14:32 GMT

### Updates

- Added support for ArcGIS feature line style support
- Added support ArcGIS feature SMS (Simple Marker Symbol) symbology
- ArcGIS Features and MapFeatureInfo tools bug fixes and improvements

## 4.1.9
Tue, 10 Oct 2023 18:48:12 GMT

_Version update only_

## 4.1.8
Fri, 06 Oct 2023 04:00:18 GMT

_Version update only_

## 4.1.7
Thu, 28 Sep 2023 21:41:33 GMT

_Version update only_

## 4.1.6
Tue, 12 Sep 2023 15:38:52 GMT

_Version update only_

## 4.1.5
Fri, 08 Sep 2023 13:37:23 GMT

_Version update only_

## 4.1.4
Thu, 07 Sep 2023 18:26:02 GMT

_Version update only_

## 4.1.3
Wed, 30 Aug 2023 15:35:27 GMT

_Version update only_

## 4.1.2
Wed, 23 Aug 2023 15:25:30 GMT

_Version update only_

## 4.1.1
Fri, 18 Aug 2023 13:02:53 GMT

_Version update only_

## 4.1.0
Mon, 14 Aug 2023 14:36:34 GMT

### Updates

- Added support for UniqueValue renderer in ArcGIS feature format
- Fix leaks in map-layers-formats tests
- Fix issues with ArcGIS feature service not providing its extent in EPSG:3857.  Also make sure default symbology is correctly applied if none is provided.
- Improved ArcGIS map-layers validation.
- Revisited getMapFeatureInfo,  it now returns graphics along with records.
- Upgrade sinon to 15.0.4
- Switch to ESLint new flat config system

## 4.0.7
Thu, 10 Aug 2023 13:19:24 GMT

_Version update only_

## 4.0.6
Mon, 24 Jul 2023 05:07:33 GMT

_Version update only_

## 4.0.5
Tue, 18 Jul 2023 12:21:56 GMT

_Version update only_

## 4.0.4
Wed, 12 Jul 2023 15:50:01 GMT

_Version update only_

## 4.0.3
Mon, 03 Jul 2023 15:28:41 GMT

_Version update only_

## 4.0.2
Wed, 21 Jun 2023 22:04:43 GMT

_Version update only_

## 4.0.1
Wed, 21 Jun 2023 20:29:14 GMT

_Version update only_

## 4.0.0
Mon, 22 May 2023 15:34:14 GMT

### Updates

- Update to eslint@8
- Upgrade TypeScript compile target to es2021.

## 3.8.0
Fri, 08 Dec 2023 15:23:59 GMT

_Version update only_

## 3.7.17
Mon, 20 Nov 2023 18:24:23 GMT

_Version update only_

## 3.7.16
Mon, 16 Oct 2023 12:49:08 GMT

_Version update only_

## 3.7.15
Tue, 10 Oct 2023 19:58:35 GMT

_Version update only_

## 3.7.14
Fri, 29 Sep 2023 16:57:16 GMT

_Version update only_

## 3.7.13
Tue, 08 Aug 2023 19:49:18 GMT

_Version update only_

## 3.7.12
Thu, 27 Jul 2023 21:50:57 GMT

_Version update only_

## 3.7.11
Tue, 11 Jul 2023 17:17:22 GMT

_Version update only_

## 3.7.10
Wed, 05 Jul 2023 13:41:21 GMT

_Version update only_

## 3.7.9
Tue, 20 Jun 2023 12:51:02 GMT

_Version update only_

## 3.7.8
Thu, 01 Jun 2023 17:00:39 GMT

_Version update only_

## 3.7.7
Wed, 24 May 2023 17:27:09 GMT

_Version update only_

## 3.7.6
Mon, 15 May 2023 18:23:41 GMT

_Version update only_

## 3.7.5
Thu, 04 May 2023 19:43:18 GMT

_Version update only_

## 3.7.4
Tue, 25 Apr 2023 17:50:35 GMT

_Version update only_

## 3.7.3
Thu, 20 Apr 2023 13:19:29 GMT

_Version update only_

## 3.7.2
Wed, 12 Apr 2023 13:12:42 GMT

_Version update only_

## 3.7.1
Mon, 03 Apr 2023 15:15:37 GMT

_Version update only_

## 3.7.0
Wed, 29 Mar 2023 15:02:27 GMT

_Version update only_

## 3.6.3
Mon, 27 Mar 2023 16:26:47 GMT

_Version update only_

## 3.6.2
Fri, 17 Mar 2023 17:52:32 GMT

_Version update only_

## 3.6.1
Fri, 24 Feb 2023 22:00:48 GMT

_Version update only_

## 3.6.0
Wed, 08 Feb 2023 14:58:40 GMT

### Updates

- Allow map-layer requiring authentication to be correctly initialized after a saved view restore.
- Map-layers oauth2 requests optimization and improvements

## 3.5.6
Fri, 24 Feb 2023 16:02:47 GMT

_Version update only_

## 3.5.5
Thu, 26 Jan 2023 22:53:27 GMT

_Version update only_

## 3.5.4
Wed, 18 Jan 2023 15:27:15 GMT

_Version update only_

## 3.5.3
Fri, 13 Jan 2023 17:23:07 GMT

_Version update only_

## 3.5.2
Wed, 11 Jan 2023 16:46:30 GMT

_Version update only_

## 3.5.1
Thu, 15 Dec 2022 16:38:29 GMT

_Version update only_

## 3.5.0
Wed, 07 Dec 2022 19:12:37 GMT

### Updates

- Improved ArcGIS feature for support servers older than version 11
- Enabled min LOD for ArcGisFeature format.

