# Change Log - @itwin/presentation-backend

This log was last generated on Thu, 10 Dec 2026 12:15:42 GMT and should not be manually modified.

## 5.16.1
Thu, 10 Dec 2026 12:15:42 GMT

_Version update only_

## 5.16.0
Thu, 03 Dec 2026 12:54:42 GMT

_Version update only_

## 5.15.2
Tue, 24 Nov 2026 18:00:26 GMT

_Version update only_

## 5.15.1
Mon, 09 Nov 2026 16:52:11 GMT

_Version update only_

## 5.15.0
Thu, 05 Nov 2026 17:47:37 GMT

### Updates

- React to changes in typing from common package. Remove unnecessary id! assertion
- Reuse quantity formatter specs within each content-formatting operation to avoid repeated spec construction.
- Improved performance of content localization by localizing response data in place instead of copying it.

## 5.14.6
Wed, 04 Nov 2026 17:35:14 GMT

_Version update only_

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

### Updates

- Improve performance of `PresentationManager.getElementProperties` overload that takes `elementIds` prop.
- Further `PresentationManager.getElementProperties` performance improvements for the case when elements have more than 1k properties and most of them come from aspects.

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

- Fix `PresentationManager.getElementProperties` failing when called with class names that match SQLite keywords.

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

### Updates

- `Presentation.initialize`: Added `maxClientManagers` prop to cap the number of concurrent client `PresentationManager` instances kept in memory (default 100, least-recently-used evicted first), bounding memory and native-resource usage from many distinct client ids.
- Presentation manager caching no longer keys on the untrusted, caller-supplied clientId. In web (RPC) deployments the manager is keyed by the authenticated user (JWT sub claim); in IPC apps a single shared manager is used. This prevents arbitrary client ids from allocating unbounded managers.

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

_Version update only_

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

### Updates

- added EditTxn apis
- Fixes possible unhandled error caused by floating promise.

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

### Updates

- Add `fieldsSelector` prop to `PresentationManager.getElementProperties` to allow including / excluding specific properties from the result. Reducing the amount of loaded properties can drastically improve performance, when the total number of properties is large.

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

### Updates

- Improve performance of `PresentationManager.getElementProperties` overload for multi-element case.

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
Thu, 16 Oct 2025 23:00:32 GMT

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

- Deprecated hierarchies-related APIs

## 5.1.9
Wed, 24 Sep 2025 17:38:08 GMT

_Version update only_

## 5.1.8
Wed, 17 Sep 2025 17:17:16 GMT

_Version update only_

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

- Add Symbols to prevent duplicate instances of package
- Fixed `PresentationRpcInterface` not returning formatted content when formatting on frontend is not setup.
- Fix `getDisplayLabelDefinitions` implementation not taking into account different formats and casings of full class name.
- Deprecate `PresentationManagerProps.schemaContextProvider`.
- The `PresentationManagerProps.defaultFormats` property has been deprecated in favor of the new `formatsProvider` property.
- Fixed `RulesetEmbedder` failling to insert ruleset into iModel if Ruleset schema is present bus CodeSpec for rulesets does not exist.
- Updated deprecation comments to new template

## 5.0.5
Wed, 06 Aug 2025 15:34:16 GMT

_Version update only_

## 5.0.4
Wed, 16 Jul 2025 14:59:59 GMT

_Version update only_

## 5.0.3
Fri, 11 Jul 2025 00:56:56 GMT

_Version update only_

## 5.0.2
Thu, 26 Jun 2025 22:16:01 GMT

_Version update only_

## 5.0.1
Tue, 17 Jun 2025 18:33:52 GMT

_Version update only_

## 5.0.0
Fri, 13 Jun 2025 20:25:38 GMT

### Updates

- Add Symbols to prevent duplicate instances of package
- Depreciate ECSqlStatement API
- Dropped support for Node 18
- Fix `getDisplayLabelDefinitions` implementation not taking into account different formats and casings of full class name.
- Added ESM support
- Add `type: "module"` to `package.json` to tell Node.js to load this package as ESM by default.
- Deprecate unified selection related APIs.
- Log ruleset ID rather than the whole ruleset in INFO level logs
- Fix Presentation RPC returning details contained within thrown errors. Instead of doing that, we now re-throw the error and let RPC system handle it (by re-throwing a generic error instead).
- Add `PresentationManager.getElementProperties` overload for specifying elements by id rather than class name.
- Remove `@internal` APIs from public barrel exports file.
- Clean up APIs deprecated in 3.x
- Clean up APIs deprecated in 3.x
- Return errors in a way native to our RPC system. For web cases that also means proper HTTP response status codes.
- Change core peer dependencies to strict version.

## 4.11.7
Thu, 13 Nov 2025 20:49:33 GMT

_Version update only_

## 4.11.6
Mon, 16 Jun 2025 15:00:15 GMT

_Version update only_

## 4.11.5
Fri, 06 Jun 2025 13:41:18 GMT

### Updates

- Fix `getDisplayLabelDefinitions` implementation not taking into account different formats and casings of full class name.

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

### Updates

- Add `PresentationManager.getElementProperties` overload for specifying elements by id rather than class name.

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

- Update snapshots for tests

## 4.9.7
Wed, 06 Nov 2024 19:23:04 GMT

_Version update only_

## 4.9.6
Tue, 05 Nov 2024 15:22:46 GMT

_Version update only_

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

### Updates

- Update snapshots for tests
- Enhanced the "single element" overload of `PresentationManager.getElementProperties` to accept a custom content parser.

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
Thu, 22 Aug 2024 17:37:07 GMT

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

- API promotions and cleanup of some `@alpha` ones.
- `RulesetEmbedder`: Add ability to specify parent `bis.Subject` for the presentation rulesets' `Subject`.

## 4.7.8
Wed, 31 Jul 2024 13:38:04 GMT

_Version update only_

## 4.7.7
Fri, 19 Jul 2024 14:52:42 GMT

_Version update only_

## 4.7.6
Fri, 12 Jul 2024 14:42:56 GMT

_Version update only_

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

_Version update only_

## 4.6.2
Sat, 08 Jun 2024 00:50:25 GMT

_Version update only_

## 4.6.1
Wed, 29 May 2024 14:35:17 GMT

_Version update only_

## 4.6.0
Mon, 13 May 2024 20:32:51 GMT

### Updates

- Fix `PresentationRpcImpl.getPagedContentSet` returning `Success` status with empty result when underlying `getPagedContent` returns an error.

## 4.5.2
Tue, 16 Apr 2024 14:46:22 GMT

### Updates

- Fix `PresentationRpcImpl.getPagedContentSet` returning `Success` status with empty result when underlying `getPagedContent` returns an error.

## 4.5.1
Wed, 03 Apr 2024 18:26:59 GMT

_Version update only_

## 4.5.0
Tue, 02 Apr 2024 19:06:00 GMT

### Updates

- Only add "descriptor only" flag when requests come through RPC or if input content flags are `undefined`. This effectively removes the flag for `getElementProperties` request (multi-elements case), which improves performance when requesting content set.
- Refactor iModel updates' tracking to work without polling. Also, the updates are now always tracked - no additional configuration is needed.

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

- Add support for Node 20.
- Fix descriptor, node path and distinct value responses not being localized
- Fixed `getElementProperties` function to pass correct content options when loading properties.
- Load built-in rulesets as code rather than separately delivered assets
- Only add "descriptor only" flag when requests come through RPC or if input content flags are `undefined`. This effectively removes the flag for `getElementProperties` request (multi-elements case), which improves performance when requesting content set.
- Allow specifying formatting props for multiple unit systems per phenomenon.
- Improve performance of `PresentationManager.getElementProperties` "multi" case by ~100%. Add a way to provide custom content parser.
- Add support for default formats when formatting values in TS (when `Presentation` is initialized with `schemaContextProvider`).
- Refactor iModel updates' tracking to work without polling. Also, the updates are now always tracked - no additional configuration is needed.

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

- Add support for Node 20.
- Fixed `getElementProperties` function to pass correct content options when loading properties.
- Load built-in rulesets as code rather than separately delivered assets
- Allow specifying formatting props for multiple unit systems per phenomenon.
- Add support for default formats when formatting values in TS (when `Presentation` is initialized with `schemaContextProvider`).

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

- Fixed Presentation RPC throwing on multiple repeated requests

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

### Updates

- Fixed Presentation RPC throwing on multiple repeated requests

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

- Upgrade sinon to 15.0.4
- Modified supplemental rules to use newer approach on creating categories
- Update supplemental rules to not use unnecessary `class` attribute in content modifier. Update docs. 
- Fix "Source Element ID" property being assigned a wrong category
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
- Documentation improvements
- Update logging categories under `PresentationBackendNativeLoggerCategory`.
- Modified supplemental rules to use new content modifier's attribute `applyOnNestedContent`
- Update `BisCore` supplemental rules to include more `RepositoryLink` properties, including from subclasses.
- Reduce default backend response timeout from 90 seconds to 5 seconds
- Fixed diagnostics not being included in error responses
- Removed IPC method used to track UI state on the backend
- Added content values formatting to `PresentationManager.getContent`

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

### Updates

- Fix `BisCore` supplemental rules for related `bis.ExternalSource` properties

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

- API promotions
- Add APIs to get hierarchy level descriptor
- Introduce unfilterable nodes and hierarchy levels

## 3.5.6
Fri, 24 Feb 2023 16:02:47 GMT

_Version update only_

## 3.5.5
Thu, 26 Jan 2023 22:53:28 GMT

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

- Deprecated PresentationManagerProps.mode property
- Deprecate unused `PresentationAssetsRootConfig.common`.
- Fix `PresentationRpcImpl` cancelling requests when it's configured to not use a request timeout at all

## 3.4.7
Wed, 30 Nov 2022 14:28:19 GMT

_Version update only_

## 3.4.6
Tue, 22 Nov 2022 14:24:19 GMT

_Version update only_

## 3.4.5
Thu, 17 Nov 2022 21:32:50 GMT

_Version update only_

## 3.4.4
Thu, 10 Nov 2022 19:32:17 GMT

_Version update only_

## 3.4.3
Fri, 28 Oct 2022 13:34:58 GMT

_Version update only_

## 3.4.2
Mon, 24 Oct 2022 13:23:45 GMT

_Version update only_

## 3.4.1
Mon, 17 Oct 2022 20:06:51 GMT

_Version update only_

## 3.4.0
Thu, 13 Oct 2022 20:24:47 GMT

### Updates

- lock down @types/semver to 7.3.10
- Updated Node types declaration to support latest v16
- Fix manager diagnostics reporting being affected by individual request diagnostics options
- Add a way to capture current context so it can be used by diagnostics handler when the request is fulfilled
- Added `PresentationManagerProps.diagnosticsCallback` property for setting up diagnostics reporting.
- Remove backend localization

## 3.3.5
Tue, 27 Sep 2022 11:50:59 GMT

_Version update only_

## 3.3.4
Thu, 08 Sep 2022 19:00:05 GMT

_Version update only_

## 3.3.3
Tue, 06 Sep 2022 20:54:19 GMT

_Version update only_

## 3.3.2
Thu, 01 Sep 2022 14:37:22 GMT

_Version update only_

## 3.3.1
Fri, 26 Aug 2022 15:40:02 GMT

_Version update only_

## 3.3.0
Thu, 18 Aug 2022 19:08:02 GMT

### Updates

- upgrade mocha to version 10.0.0
- cancel presentation request when it is removed from pending list

## 3.2.9
Fri, 26 Aug 2022 14:21:40 GMT

_Version update only_

## 3.2.8
Tue, 09 Aug 2022 15:52:41 GMT

_Version update only_

## 3.2.7
Mon, 01 Aug 2022 13:36:56 GMT

_Version update only_

## 3.2.6
Fri, 15 Jul 2022 19:04:43 GMT

_Version update only_

## 3.2.5
Wed, 13 Jul 2022 15:45:53 GMT

_Version update only_

## 3.2.4
Tue, 21 Jun 2022 18:06:33 GMT

_Version update only_

## 3.2.3
Fri, 17 Jun 2022 15:18:39 GMT

_Version update only_

## 3.2.2
Fri, 10 Jun 2022 16:11:37 GMT

### Updates

- Add support for nth level element selection scopes

## 3.2.1
Tue, 07 Jun 2022 15:02:57 GMT

_Version update only_

## 3.2.0
Fri, 20 May 2022 13:10:54 GMT

### Updates

- Repository model label calculation fix
- Move schemas preloading logic from PresentationManager to Presentation.

## 3.1.3
Fri, 15 Apr 2022 13:49:25 GMT

_Version update only_

## 3.1.2
Wed, 06 Apr 2022 22:27:56 GMT

_Version update only_

## 3.1.1
Thu, 31 Mar 2022 15:55:48 GMT

_Version update only_

## 3.1.0
Tue, 29 Mar 2022 20:53:47 GMT

### Updates

- Fix RPC requests' memoization causing similar requests to different iModels to be memoized as a single request.

## 3.0.3
Fri, 25 Mar 2022 15:10:02 GMT

_Version update only_

## 3.0.2
Thu, 10 Mar 2022 21:18:13 GMT

### Updates

- Fix RPC requests' memoization causing similar requests to different iModels to be memoized as a single request.

## 3.0.1
Thu, 24 Feb 2022 15:26:55 GMT

_Version update only_

## 3.0.0
Mon, 24 Jan 2022 14:00:52 GMT

### Updates

- Existing ruleset configurations were updated to no longer use deprecated rule versions for iModel.js 3.0.
- Upgrade target to ES2019
- fix ecsql row format
- rename to @itwin/presentation-backend
- remove ClientRequestContext and its subclasses
- Clean up deprecated APIs
- Added API to get properties of all elements.
- Added `PresentationManager.getContentSources` API to retrieve information about where content for specific types of elements comes from.
- Fix class and schema names in RelatedProperties rule for ElementOwnsUniqueAspect relationship.
- Fix Presentation IPC handler not being registered until the first Presentation request is made.
- Enforce valid page options on getElementProperties request when requesting properties of multiple elements.
- Fix for getElementProperties request when requesting all elements of specific classes
- Use async iterator when getting properties of multiple elements.
- Add `getContentInstanceKeys` RPC to efficiently get content instance keys.
- Restructure backend's initialization props
- Remove `PresentationManager.loadHierarchy` API.
- Fix ruleset variables storing in IPC apps
- Updated `RulesetEmbedder` to allow calling callbacks before and after Model/Element is inserted or updated
- Changed uses of `PresentationUnitSystem` to `UnitSystemKey`.
- Always create unique ruleset id when handling nodes requests
- remove ClientRequestContext.current
- remove requestContext argument from importSchemas

## 2.19.28
Wed, 12 Jan 2022 14:52:38 GMT

_Version update only_

## 2.19.27
Wed, 05 Jan 2022 20:07:20 GMT

_Version update only_

## 2.19.26
Wed, 08 Dec 2021 20:54:53 GMT

_Version update only_

## 2.19.25
Fri, 03 Dec 2021 20:05:49 GMT

_Version update only_

## 2.19.24
Mon, 29 Nov 2021 18:44:31 GMT

_Version update only_

## 2.19.23
Mon, 22 Nov 2021 20:41:40 GMT

_Version update only_

## 2.19.22
Wed, 17 Nov 2021 01:23:26 GMT

_Version update only_

## 2.19.21
Wed, 10 Nov 2021 10:58:24 GMT

_Version update only_

## 2.19.20
Fri, 29 Oct 2021 16:14:22 GMT

_Version update only_

## 2.19.19
Mon, 25 Oct 2021 16:16:25 GMT

_Version update only_

## 2.19.18
Thu, 21 Oct 2021 20:59:44 GMT

_Version update only_

## 2.19.17
Thu, 14 Oct 2021 21:19:43 GMT

_Version update only_

## 2.19.16
Mon, 11 Oct 2021 17:37:46 GMT

_Version update only_

## 2.19.15
Fri, 08 Oct 2021 16:44:23 GMT

_Version update only_

## 2.19.14
Fri, 01 Oct 2021 13:07:03 GMT

_Version update only_

## 2.19.13
Tue, 21 Sep 2021 21:06:40 GMT

_Version update only_

## 2.19.12
Wed, 15 Sep 2021 18:06:46 GMT

_Version update only_

## 2.19.11
Thu, 09 Sep 2021 21:04:58 GMT

_Version update only_

## 2.19.10
Wed, 08 Sep 2021 14:36:01 GMT

_Version update only_

## 2.19.9
Wed, 25 Aug 2021 15:36:01 GMT

_Version update only_

## 2.19.8
Mon, 23 Aug 2021 13:23:13 GMT

_Version update only_

## 2.19.7
Fri, 20 Aug 2021 17:47:22 GMT

_Version update only_

## 2.19.6
Tue, 17 Aug 2021 20:34:29 GMT

_Version update only_

## 2.19.5
Fri, 13 Aug 2021 21:48:09 GMT

_Version update only_

## 2.19.4
Thu, 12 Aug 2021 13:09:26 GMT

_Version update only_

## 2.19.3
Wed, 04 Aug 2021 20:29:34 GMT

_Version update only_

## 2.19.2
Tue, 03 Aug 2021 18:26:23 GMT

_Version update only_

## 2.19.1
Thu, 29 Jul 2021 20:01:11 GMT

_Version update only_

## 2.19.0
Mon, 26 Jul 2021 12:21:25 GMT

### Updates

- Set `RelatedPropertiesSpecification.skipIfDuplicate` attribute to all specifications in default BisCore ruleset to allow overriding them.

## 2.18.4
Tue, 10 Aug 2021 19:35:13 GMT

_Version update only_

## 2.18.3
Wed, 28 Jul 2021 17:16:30 GMT

_Version update only_

## 2.18.2
Mon, 26 Jul 2021 16:18:31 GMT

_Version update only_

## 2.18.1
Fri, 16 Jul 2021 17:45:09 GMT

_Version update only_

## 2.18.0
Fri, 09 Jul 2021 18:11:24 GMT

### Updates

- Add `PresentationManager.getElementProperties` to get properties for a single element in a simplified way.
- Add `PresentationRpcInterface.getElementProperties` and related APIs

## 2.17.3
Mon, 26 Jul 2021 16:08:36 GMT

_Version update only_

## 2.17.2
Thu, 08 Jul 2021 15:23:00 GMT

_Version update only_

## 2.17.1
Fri, 02 Jul 2021 15:38:31 GMT

### Updates

- Do not initialize UpdatesTracker if IPC host is not available. Fixes a problem of presentation manager trying to use IPC after changes to the iModel are made.

## 2.17.0
Mon, 28 Jun 2021 16:20:11 GMT

### Updates

- Fix previous `RulesetVariable` values not being deserialized when comparing hierarchies
- Add ability to unset a ruleset variable value

## 2.16.10
Thu, 22 Jul 2021 20:23:45 GMT

_Version update only_

## 2.16.9
Tue, 06 Jul 2021 22:08:34 GMT

_Version update only_

## 2.16.8
Fri, 02 Jul 2021 17:40:46 GMT

_Version update only_

## 2.16.7
Mon, 28 Jun 2021 18:13:04 GMT

_Version update only_

## 2.16.6
Mon, 28 Jun 2021 13:12:55 GMT

_Version update only_

## 2.16.5
Fri, 25 Jun 2021 16:03:01 GMT

_Version update only_

## 2.16.4
Wed, 23 Jun 2021 17:09:07 GMT

_Version update only_

## 2.16.3
Wed, 16 Jun 2021 20:29:32 GMT

_Version update only_

## 2.16.2
Thu, 03 Jun 2021 18:08:11 GMT

_Version update only_

## 2.16.1
Thu, 27 May 2021 20:04:22 GMT

_Version update only_

## 2.16.0
Mon, 24 May 2021 15:58:39 GMT

### Updates

- Expose `ExternalSource -> RepositoryLink` related properties when showing `Element` content
- Fix invalid `ElementOwnsUniqueAspect` relationship name being specified in BisCore supplemental ruleset. This caused unique aspects not being loaded for physical and spatial location type definition elements.
- Add missing related properties specifications for core element types
- Release tags' review
- Add BisCore 1.0.2 requirement for `ExternalSourceAspect` rule
- Start showing more `TypeDefinitionElement` properties

## 2.15.6
Wed, 26 May 2021 15:55:19 GMT

_Version update only_

## 2.15.5
Thu, 20 May 2021 15:06:26 GMT

_Version update only_

## 2.15.4
Tue, 18 May 2021 21:59:07 GMT

_Version update only_

## 2.15.3
Mon, 17 May 2021 13:31:38 GMT

_Version update only_

## 2.15.2
Wed, 12 May 2021 18:08:13 GMT

_Version update only_

## 2.15.1
Wed, 05 May 2021 13:18:31 GMT

_Version update only_

## 2.15.0
Fri, 30 Apr 2021 12:36:58 GMT

### Updates

- Disable hierarchy preloading

## 2.14.4
Thu, 22 Apr 2021 21:07:33 GMT

_Version update only_

## 2.14.3
Thu, 15 Apr 2021 15:13:16 GMT

_Version update only_

## 2.14.2
Thu, 08 Apr 2021 14:30:09 GMT

_Version update only_

## 2.14.1
Mon, 05 Apr 2021 16:28:00 GMT

_Version update only_

## 2.14.0
Fri, 02 Apr 2021 13:18:42 GMT

### Updates

- Added Ipc method 'updateHierarchyState' to allow storing hierarchy state on backend
- Added Ipc handler to allow setting ruleset variables on backend in IpcApps
- Show `UserLabel` and `CodeValue` properties for `PhysicalType` and `SpatialLocationType` elements

## 2.13.0
Tue, 09 Mar 2021 20:28:13 GMT

### Updates

- Added a way to set default property formatting
- Enforce max result set size for hierarchy compare.
- Updated to use TypeScript 4.1
- begin rename project from iModel.js to iTwin.js

## 2.12.3
Mon, 08 Mar 2021 15:32:00 GMT

_Version update only_

## 2.12.2
Wed, 03 Mar 2021 18:48:53 GMT

_Version update only_

## 2.12.1
Tue, 23 Feb 2021 20:54:45 GMT

_Version update only_

## 2.12.0
Thu, 18 Feb 2021 22:10:13 GMT

### Updates

- Associate update records with iModel key.

## 2.11.2
Thu, 18 Feb 2021 02:50:59 GMT

_Version update only_

## 2.11.1
Thu, 04 Feb 2021 17:22:41 GMT

_Version update only_

## 2.11.0
Thu, 28 Jan 2021 13:39:27 GMT

### Updates

- Lock react-select to 3.1.0 and @types/react-select to 3.0.26 until we can fi
- Add ability to control content cache size

## 2.10.3
Fri, 08 Jan 2021 18:34:03 GMT

_Version update only_

## 2.10.2
Fri, 08 Jan 2021 14:52:02 GMT

_Version update only_

## 2.10.1
Tue, 22 Dec 2020 00:53:38 GMT

_Version update only_

## 2.10.0
Fri, 18 Dec 2020 18:24:01 GMT

### Updates

- Add `PresentationBackendNativeLoggerCategory.ECPresentation_Localization` for localization-related logs
- Allow specifying asset path overrides separately for 'presentation-common' and 'presentation-backend' packages

## 2.9.9
Sun, 13 Dec 2020 19:00:03 GMT

_Version update only_

## 2.9.8
Fri, 11 Dec 2020 02:57:36 GMT

_Version update only_

## 2.9.7
Wed, 09 Dec 2020 20:58:23 GMT

_Version update only_

## 2.9.6
Mon, 07 Dec 2020 18:40:48 GMT

_Version update only_

## 2.9.5
Sat, 05 Dec 2020 01:55:56 GMT

### Updates

- Add ability to control content cache size

## 2.9.4
Wed, 02 Dec 2020 20:55:40 GMT

_Version update only_

## 2.9.3
Mon, 23 Nov 2020 20:57:56 GMT

_Version update only_

## 2.9.2
Mon, 23 Nov 2020 15:33:50 GMT

_Version update only_

## 2.9.1
Thu, 19 Nov 2020 17:03:42 GMT

_Version update only_

## 2.9.0
Wed, 18 Nov 2020 16:01:50 GMT

### Updates

- Add cache config to PresentationManager props in order to control cache type and directory.
- Support getting distinct values for x-to-many related properties
- Re-export `WithClientRequestContext` interface through the barrel file

## 2.8.1
Tue, 03 Nov 2020 00:33:56 GMT

_Version update only_

## 2.8.0
Fri, 23 Oct 2020 17:04:02 GMT

### Updates

- Add ability to get per-request diagnostic logs by specifying `diagnostics` options in RPC request
- Allow computing selection of removed elements. Simply ignore ids that are not found.

## 2.7.6
Wed, 11 Nov 2020 16:28:23 GMT

_Version update only_

## 2.7.5
Fri, 23 Oct 2020 16:23:50 GMT

_Version update only_

## 2.7.4
Mon, 19 Oct 2020 17:57:02 GMT

_Version update only_

## 2.7.3
Wed, 14 Oct 2020 17:00:59 GMT

_Version update only_

## 2.7.2
Tue, 13 Oct 2020 18:20:39 GMT

_Version update only_

## 2.7.1
Thu, 08 Oct 2020 13:04:35 GMT

_Version update only_

## 2.7.0
Fri, 02 Oct 2020 18:03:32 GMT

### Updates

- Allow requesting distinct content values with `DescriptorOverrides` rather than descriptor itself

## 2.6.5
Sat, 26 Sep 2020 16:06:34 GMT

_Version update only_

## 2.6.4
Tue, 22 Sep 2020 17:40:07 GMT

_Version update only_

## 2.6.3
Mon, 21 Sep 2020 14:47:10 GMT

_Version update only_

## 2.6.2
Mon, 21 Sep 2020 13:07:44 GMT

_Version update only_

## 2.6.1
Fri, 18 Sep 2020 13:15:09 GMT

_Version update only_

## 2.6.0
Thu, 17 Sep 2020 13:16:12 GMT

### Updates

- Moved ESLint configuration to a plugin
- Make `PresentationManagerProps.cacheDirectory` @beta

## 2.5.5
Wed, 02 Sep 2020 17:42:23 GMT

_Version update only_

## 2.5.4
Fri, 28 Aug 2020 15:34:15 GMT

_Version update only_

## 2.5.3
Wed, 26 Aug 2020 11:46:00 GMT

_Version update only_

## 2.5.2
Tue, 25 Aug 2020 22:09:08 GMT

_Version update only_

## 2.5.1
Mon, 24 Aug 2020 18:13:04 GMT

_Version update only_

## 2.5.0
Thu, 20 Aug 2020 20:57:10 GMT

### Updates

- Add ability to compare hierarchies based on ruleset variables.
- Switch to ESLint

## 2.4.2
Fri, 14 Aug 2020 16:34:09 GMT

_Version update only_

## 2.4.1
Fri, 07 Aug 2020 19:57:43 GMT

_Version update only_

## 2.4.0
Tue, 28 Jul 2020 16:26:24 GMT

### Updates

- Add overloads of `PresentationManager` methods that take a single object with all the parameters.

## 2.3.3
Thu, 23 Jul 2020 12:57:15 GMT

_Version update only_

## 2.3.2
Tue, 14 Jul 2020 23:50:36 GMT

_Version update only_

## 2.3.1
Mon, 13 Jul 2020 18:50:14 GMT

_Version update only_

## 2.3.0
Fri, 10 Jul 2020 17:23:14 GMT

### Updates

- geometry clip containment
- Add ability to request distinct values in pages using field descriptors.
- Expose logger categories similar to how it's done in core
- Log RPC requests and their parameters

## 2.2.1
Tue, 07 Jul 2020 14:44:52 GMT

_Version update only_

## 2.2.0
Fri, 19 Jun 2020 14:10:03 GMT

_Version update only_

## 2.1.0
Thu, 28 May 2020 22:48:59 GMT

### Updates

- Pass ruleset variables with request options instead of setting them in variables manager.
- Added ability to use single manager for all clients

## 2.0.0
Wed, 06 May 2020 13:17:49 GMT

### Updates

- Clean up deprecated APIs
- Change argument lists to props object
- Move some @beta APIs to @public
- When loading related SpatialLocationType and PhysicalType properties, also load their Aspect properties
- Fix aspect relationship class names in BisCore supplemental ruleset
- Fix presentation backend not finding its assets when webpacked
- Fix assets lookup on electron and add a way to override the path
- Use correct physical element ID when looking for related functional element when calculating functional-assembly and functional-top-assembly scoped selection
- Fix functional scopes for `BisCore.GeometricElement3d` elements
- Added ability to control hierarchy cache location
- Log when `PresentationManager` instances are created and disposed
- Return related functional element key when computing 3d element selection
- Separate tests from source
- Add ability to set active units system for property values formatting
- Add ability to compare hierarchies created using different rules
- Upgrade to Rush 5.23.2

## 1.14.1
Wed, 22 Apr 2020 19:04:00 GMT

_Version update only_

## 1.14.0
Tue, 31 Mar 2020 15:44:19 GMT

_Version update only_

## 1.13.0
Wed, 04 Mar 2020 16:16:31 GMT

### Updates

- Fix functional scopes for `BisCore.GeometricElement3d` elements

## 1.12.0
Wed, 12 Feb 2020 17:45:50 GMT

### Updates

- Add new hidden 'functional' selection scopes: 'functional-element', 'functional-assembly', 'functional-top-assembly'
- Update 'functional' hilite rules up to the latest requirements, including recursive lookup both at functional and graphical part of the relationship path
- Ignore invalid IDs when computing element selection instead of failing the whole operation

## 1.11.0
Wed, 22 Jan 2020 19:24:12 GMT

### Updates

- Changed node label type from string to LabelDefinition
- Upgrade to TypeScript 3.7.2.

## 1.10.0
Tue, 07 Jan 2020 19:44:01 GMT

_Version update only_

## 1.9.0
Tue, 10 Dec 2019 18:08:56 GMT

### Updates

- Update sinon version.

## 1.8.0
Fri, 22 Nov 2019 14:03:34 GMT

### Updates

- Add BisCore supplemental rules to create 'Source File Information' group for BisCore:Elements

## 1.7.0
Fri, 01 Nov 2019 13:28:37 GMT

### Updates

- Add support for read-only PresentationManager mode

## 1.6.0
Wed, 09 Oct 2019 20:28:42 GMT

### Updates

- Add hilite rules for Functional schema
- Add 'functional' selection scope

## 1.5.0
Mon, 30 Sep 2019 22:28:48 GMT

### Updates

- Fix handling of requests that throw, including canceled requests
- Add ability to force-load all hierarchy with the given imodel and ruleset
- Add module descriptions
- Added Ruleset and Ruleset variables to request options to make presentation backend stateless
- Upgrade to TypeScript 3.6.2

## 1.4.0
Tue, 10 Sep 2019 12:09:49 GMT

### Updates

- Renamed category Miscellaneous to General
- Include related LinkElement properties when creating content for Elements

## 1.3.0
Tue, 13 Aug 2019 20:25:53 GMT

_Version update only_

## 1.2.0
Wed, 24 Jul 2019 11:47:26 GMT

_Version update only_

## 1.1.0
Mon, 01 Jul 2019 19:04:29 GMT

### Updates

- Reorganize docs script output
- Optionally allow asking PresentationManager to pre-load all ECSchemas on iModel open (see `enableSchemasPreload` prop)
- Update to TypeScript 3.5

## 1.0.0
Mon, 03 Jun 2019 18:09:39 GMT

### Updates

- Increased default backend timeout up to 90 seconds.
- Removed backend timeout when it is set to 0.
- Added backend timeout closure when request is completed.
- Timeout clearing moved to 'finally' block
- Added presentation request timing out if it takes longer that predefined periond of time.
- Add release tags
- Cleanup API
- Refactor RPC interface to use pure JSON objects

## 0.191.0
Mon, 13 May 2019 15:52:05 GMT

### Updates

- Adds parameter for api-extractor to validate missing release tags
- Remove requirement that JavaScript classnames match BIS classnames
- Fix broken links
- Fix marshaling class instances through RPC by removing use of Readonly
- Fix content requests for BisCore.Element instances when only the base class name is specified (usual case when selecting elements from the viewport)
- Disable "category" and "model" selection scopes
- Dispose PresentationManager in the same client request context as it was created in.
- Fix `computeSelection` and content requests failing when given a key with invalid BisCore:Element id
- Add APIs to retrieve instance labels
- Fixed `PresentationRpcImpl.computeSelection` for "model", "category" and "element" scope to return specific class names instead of "BisCore:Model", "BisCore:Category" or "BisCore:Element"
- Allow requesting content with descriptor overrides instead of descriptor. This allows to competely avoid a descriptor request when content customization requirements are the same for all kinds of content
- Do not attempt to handle transient element ids when computing selection based on scope
- Setup a generic context for tracking client requests, and made various related enhancements to logging, usage tracking and authorization. 
- Upgrade TypeDoc dependency to 0.14.2

## 0.190.0
Thu, 14 Mar 2019 14:26:49 GMT

### Updates

- Fix test scripts for unix systems

## 0.189.0
Wed, 06 Mar 2019 15:41:22 GMT

### Updates

- Changes package.json to include api-extractor and adds api-extractor.json
- Wrapped PresentationRpcImpl method response values in PresentationRpcInterface object.
- Use new buildIModelJsBuild script
- PresentationManager now converts locale string to lower case when creating request parameters.
- Remove unneeded typedoc plugin dependency
- Add hardcoded implementations for 'element', 'assembly', 'top-assembly', 'category', 'model' selection scopes
- RPC Interface changes to optimize getting first page of nodes/content
- Upgrade to TypeScript 3.2.2

## 0.188.0
Wed, 16 Jan 2019 16:36:09 GMT

_Version update only_

## 0.187.0
Tue, 15 Jan 2019 15:18:59 GMT

_Version update only_

## 0.186.0
Mon, 14 Jan 2019 23:09:10 GMT

_Version update only_

## 0.185.0
Fri, 11 Jan 2019 18:29:00 GMT

_Version update only_

## 0.184.0
Thu, 10 Jan 2019 22:46:17 GMT

_Version update only_

## 0.183.0
Mon, 07 Jan 2019 21:49:21 GMT

_Version update only_

## 0.182.0
Mon, 07 Jan 2019 13:31:34 GMT

### Updates

- Move to Node 10

## 0.181.0
Fri, 04 Jan 2019 13:02:40 GMT

### Updates

- Move to Node 10

## 0.180.0
Wed, 02 Jan 2019 15:18:23 GMT

_Version update only_

## 0.179.0
Wed, 19 Dec 2018 18:26:14 GMT

### Updates

- Added RulesetEmbedder to embed and get rules to/from iModelDb

## 0.178.0
Thu, 13 Dec 2018 22:06:10 GMT

_Version update only_

## 0.177.0
Wed, 12 Dec 2018 17:21:31 GMT

_Version update only_

## 0.176.0
Mon, 10 Dec 2018 21:19:45 GMT

_Version update only_

## 0.175.0
Mon, 10 Dec 2018 17:08:55 GMT

_Version update only_

## 0.174.0
Mon, 10 Dec 2018 13:24:09 GMT

### Updates

- Remove unused dependencies, add `build:watch` script

## 0.173.0
Thu, 06 Dec 2018 22:03:29 GMT

_Version update only_

## 0.172.0
Tue, 04 Dec 2018 17:24:39 GMT

_Version update only_

## 0.171.0
Mon, 03 Dec 2018 18:52:58 GMT

_Version update only_

## 0.170.0
Mon, 26 Nov 2018 19:38:42 GMT

_Version update only_

## 0.169.0
Tue, 20 Nov 2018 16:17:15 GMT

_Version update only_

## 0.168.0
Sat, 17 Nov 2018 14:20:11 GMT

_Version update only_

## 0.167.0
Fri, 16 Nov 2018 21:45:44 GMT

_Version update only_

## 0.166.0
Mon, 12 Nov 2018 16:42:10 GMT

_Version update only_

## 0.165.0
Mon, 12 Nov 2018 15:47:00 GMT

_Version update only_

## 0.164.0
Thu, 08 Nov 2018 17:59:20 GMT

### Updates

- Updated to TypeScript 3.1

## 0.163.0
Wed, 31 Oct 2018 20:55:37 GMT

_Version update only_

## 0.162.0
Wed, 24 Oct 2018 19:20:06 GMT

### Updates

- Fixed reduced test coverage

## 0.161.0
Fri, 19 Oct 2018 13:04:14 GMT

_Version update only_

## 0.160.0
Wed, 17 Oct 2018 18:18:38 GMT

_Version update only_

## 0.159.0
Tue, 16 Oct 2018 14:09:09 GMT

_Version update only_

## 0.158.0
Mon, 15 Oct 2018 19:36:09 GMT

_Version update only_

## 0.157.0
Sun, 14 Oct 2018 17:20:06 GMT

### Updates

- Fixing scripts for linux

## 0.156.0
Fri, 12 Oct 2018 23:00:10 GMT

### Updates

- Initial release

