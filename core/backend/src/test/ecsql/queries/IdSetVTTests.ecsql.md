Copyright © Bentley Systems, Incorporated. All rights reserved. See [LICENSE.md](../../../../LICENSE.md) for license terms and full copyright notice.

# Testing returned values of IdSet virtual table

- dataset: AllProperties.bim

```sql
SELECT id from IdSet(?)
```

- bindIdSet 1, [0x15, 0x18, 0x19]

| className | accessString | generated | index | jsonName | name | extendedType | typeName | type | originPropertyName |
| --------- | ------------ | --------- | ----- | -------- | ---- | ------------ | -------- | ---- | ------------------ |
|           | id           | false     | 0     | id       | id   | Id           | long     | Id   | id                 |

| id   |
| ---- |
| 0x15 |
| 0x18 |
| 0x19 |

# Testing returned values of IdSet virtual table with alias

- dataset: AllProperties.bim

```sql
SELECT id a from IdSet(?)
```

- bindIdSet 1, [0x15, 0x18, 0x19]

| className | accessString | generated | index | jsonName | name | extendedType | typeName | type | originPropertyName |
| --------- | ------------ | --------- | ----- | -------- | ---- | ------------ | -------- | ---- | ------------------ |
|           | a            | true      | 0     | a        | a    | Id           | long     | Id   | id                 |

| a    |
| ---- |
| 0x15 |
| 0x18 |
| 0x19 |

# Testing one level subquery with IdSet for QueryReaders

- dataset: AllProperties.bim
- mode: QueryReader

```sql
SELECT * FROM (SELECT id a from IdSet(?))
```

- bindIdSet 1, [0x15, 0x18, 0x19]

| className | accessString | generated | index | jsonName | name | extendedType | typeName | type | originPropertyName |
| --------- | ------------ | --------- | ----- | -------- | ---- | ------------ | -------- | ---- | ------------------ |
|           | a            | true      | 0     | a        | a    | Id           | long     | Id   | id                 |

| a    |
| ---- |
| 0x15 |
| 0x18 |
| 0x19 |

# Testing one level subquery with IdSet for Statement

- dataset: AllProperties.bim
- mode: Statement

```sql
SELECT * FROM (SELECT id a from IdSet(?))
```

- bindIdSet 1, [0x15, 0x18, 0x19]

| className | accessString | generated | index | jsonName | name | extendedType | typeName | type | originPropertyName |
| --------- | ------------ | --------- | ----- | -------- | ---- | ------------ | -------- | ---- | ------------------ |
|           | a            | true      | 0     | a        | a    | Id           | long     | Id   | undefined          |

| a    |
| ---- |
| 0x15 |
| 0x18 |
| 0x19 |

# Testing TWO level subquery with IdSet for QueryReaders

- dataset: AllProperties.bim
- mode: QueryReader

```sql
SELECT * FROM (SELECT * FROM (SELECT id a from IdSet(?)))
```

- bindIdSet 1, [0x15, 0x18, 0x19]

| className | accessString | generated | index | jsonName | name | extendedType | typeName | type | originPropertyName |
| --------- | ------------ | --------- | ----- | -------- | ---- | ------------ | -------- | ---- | ------------------ |
|           | a            | true      | 0     | a        | a    | Id           | long     | Id   | id                 |

| a    |
| ---- |
| 0x15 |
| 0x18 |
| 0x19 |

# Testing TWO level subquery with IdSet for Statement

- dataset: AllProperties.bim
- mode: Statement

```sql
SELECT * FROM (SELECT * FROM (SELECT id a from IdSet(?)))
```

- bindIdSet 1, [0x15, 0x18, 0x19]

| className | accessString | generated | index | jsonName | name | extendedType | typeName | type | originPropertyName |
| --------- | ------------ | --------- | ----- | -------- | ---- | ------------ | -------- | ---- | ------------------ |
|           | a            | true      | 0     | a        | a    | Id           | long     | Id   | undefined          |

| a    |
| ---- |
| 0x15 |
| 0x18 |
| 0x19 |

# Testing TWO level subquery with IdSet with column alias for QueryReaders

- dataset: AllProperties.bim
- mode: QueryReader

```sql
SELECT a FROM (SELECT * FROM (SELECT id a from IdSet(?)))
```

- bindIdSet 1, [0x15, 0x18, 0x19]

| className | accessString | generated | index | jsonName | name | extendedType | typeName | type | originPropertyName |
| --------- | ------------ | --------- | ----- | -------- | ---- | ------------ | -------- | ---- | ------------------ |
|           | a            | true      | 0     | a        | a    | Id           | long     | Id   | id                 |

| a    |
| ---- |
| 0x15 |
| 0x18 |
| 0x19 |

# Testing TWO level subquery with IdSet with column alias for Statement

- dataset: AllProperties.bim
- mode: Statement

```sql
SELECT a FROM (SELECT * FROM (SELECT id a from IdSet(?)))
```

- bindIdSet 1, [0x15, 0x18, 0x19]

| className | accessString | generated | index | jsonName | name | extendedType | typeName | type | originPropertyName |
| --------- | ------------ | --------- | ----- | -------- | ---- | ------------ | -------- | ---- | ------------------ |
|           | a            | true      | 0     | a        | a    | id           | long     | Id   | undefined          |

| a    |
| ---- |
| 0x15 |
| 0x18 |
| 0x19 |

# Testing with hard coded json string with hex ids

- dataset: AllProperties.bim

```sql
SELECT i FROM aps.TestElement,ECVLib.IdSet('["0x15", "0x18", "0x19"]') where id = ECInstanceId
```

| className                | accessString | generated | index | jsonName | name | extendedType | typeName | type | originPropertyName |
| ------------------------ | ------------ | --------- | ----- | -------- | ---- | ------------ | -------- | ---- | ------------------ |
| AllProperties:IPrimitive | i            | false     | 0     | i        | i    | undefined    | int      | Int  | i                  |

| i   |
| --- |
| 101 |
| 104 |
| 105 |

# Testing with hard coded json string with decimal ids

- dataset: AllProperties.bim

```sql
SELECT i FROM aps.TestElement,IdSet('[21, 24, "25"]') where id = ECInstanceId
```

| className                | accessString | generated | index | jsonName | name | extendedType | typeName | type | originPropertyName |
| ------------------------ | ------------ | --------- | ----- | -------- | ---- | ------------ | -------- | ---- | ------------------ |
| AllProperties:IPrimitive | i            | false     | 0     | i        | i    | undefined    | int      | Int  | i                  |

| i   |
| --- |
| 101 |
| 104 |
| 105 |

# Testing INNER JOINS with IdSet

- dataset: AllProperties.bim
- bindIdSet 1, [0x15, 0x18, 0x19]

```sql
SELECT e.i FROM aps.TestElement e INNER JOIN IdSet(?) v ON e.ECInstanceId = v.id
```

| className                | accessString | generated | index | jsonName | name | extendedType | typeName | type | originPropertyName |
| ------------------------ | ------------ | --------- | ----- | -------- | ---- | ------------ | -------- | ---- | ------------------ |
| AllProperties:IPrimitive | i            | false     | 0     | i        | i    | undefined    | int      | Int  | i                  |

| i   |
| --- |
| 101 |
| 104 |
| 105 |

# Testing INNER JOINS with IdSet and also select VirtualProp

- dataset: AllProperties.bim
- bindIdSet 1, [0x15, 0x18, 0x19]

```sql
SELECT
  e.i,
  v.id
FROM
  aps.TestElement e
  INNER JOIN IdSet (?) v ON v.id = e.ECInstanceId
```

| className                | accessString | generated | index | jsonName | name | extendedType | typeName | type | originPropertyName |
| ------------------------ | ------------ | --------- | ----- | -------- | ---- | ------------ | -------- | ---- | ------------------ |
| AllProperties:IPrimitive | i            | false     | 0     | i        | i    | undefined    | int      | Int  | i                  |
|                          | id           | false     | 1     | id       | id   | Id           | long     | Id   | id                 |

| i   | id   |
| --- | ---- |
| 101 | 0x15 |
| 104 | 0x18 |
| 105 | 0x19 |

# Testing INNER JOIN with string prop

- dataset: AllProperties.bim
- bindIdSet 1, [0x15, 0x18, 0x19]

```sql
SELECT
  e.ECInstanceId,
  e.s,
  v.id
FROM
  aps.TestElement e
  JOIN IdSet (?) v ON e.ECInstanceId = v.id
```

| className                | accessString | generated | index | jsonName | name         | extendedType | typeName | type   | originPropertyName |
| ------------------------ | ------------ | --------- | ----- | -------- | ------------ | ------------ | -------- | ------ | ------------------ |
|                          | ECInstanceId | false     | 0     | id       | ECInstanceId | Id           | long     | Id     | ECInstanceId       |
| AllProperties:IPrimitive | s            | false     | 1     | s        | s            | undefined    | string   | String | s                  |
|                          | id           | false     | 2     | id_1     | id           | Id           | long     | Id     | id                 |

| ECInstanceId | s    | id   |
| ------------ | ---- | ---- |
| 0x15         | str1 | 0x15 |
| 0x18         | str4 | 0x18 |
| 0x19         | str5 | 0x19 |

# Testing LEFT OUTER JOIN on virtual table

- dataset: AllProperties.bim
- bindIdSet 1, [0x15, 0x18, 0x19]

```sql
SELECT
  e.ECInstanceId,
  e.i,
  v.id
FROM
  IdSet (?) v
  LEFT OUTER JOIN aps.TestElement e ON e.ECInstanceId = v.id
```

| className                | accessString | generated | index | jsonName | name         | extendedType | typeName | type | originPropertyName |
| ------------------------ | ------------ | --------- | ----- | -------- | ------------ | ------------ | -------- | ---- | ------------------ |
|                          | ECInstanceId | false     | 0     | id       | ECInstanceId | Id           | long     | Id   | ECInstanceId       |
| AllProperties:IPrimitive | i            | false     | 1     | i        | i            | undefined    | int      | Int  | i                  |
|                          | id           | false     | 2     | id_1     | id           | Id           | long     | Id   | id                 |

| ECInstanceId | i   | id   |
| ------------ | --- | ---- |
| 0x15         | 101 | 0x15 |
| 0x18         | 104 | 0x18 |
| 0x19         | 105 | 0x19 |

# Testing LEFT OUTER JOIN on test table

- dataset: AllProperties.bim
- bindIdSet 1, [0x15, 0x18, 0x19]

```sql
SELECT
  e.ECInstanceId,
  e.i,
  v.id
FROM
  aps.TestElement e
  LEFT OUTER JOIN IdSet (?) v ON e.ECInstanceId = v.id
```

| className                | accessString | generated | index | jsonName | name         | extendedType | typeName | type | originPropertyName |
| ------------------------ | ------------ | --------- | ----- | -------- | ------------ | ------------ | -------- | ---- | ------------------ |
|                          | ECInstanceId | false     | 0     | id       | ECInstanceId | Id           | long     | Id   | ECInstanceId       |
| AllProperties:IPrimitive | i            | false     | 1     | i        | i            | undefined    | int      | Int  | i                  |
|                          | id           | false     | 2     | id_1     | id           | Id           | long     | Id   | id                 |

| ECInstanceId | i   | id        |
| ------------ | --- | --------- |
| 0x14         | 100 | undefined |
| 0x15         | 101 | 0x15      |
| 0x16         | 102 | undefined |
| 0x17         | 103 | undefined |
| 0x18         | 104 | 0x18      |
| 0x19         | 105 | 0x19      |
| 0x1a         | 106 | undefined |
| 0x1b         | 107 | undefined |
| 0x1c         | 108 | undefined |
| 0x1d         | 109 | undefined |

# Testing CROSS JOIN on test table

- dataset: AllProperties.bim
- bindIdSet 1, [0x15, 0x18, 0x19]

```sql
SELECT
  e.S,
  e.i,
  v.id
FROM
  aps.TestElement e
  CROSS JOIN IdSet (?) v
```

| className                | accessString | generated | index | jsonName | name | extendedType | typeName | type   | originPropertyName |
| ------------------------ | ------------ | --------- | ----- | -------- | ---- | ------------ | -------- | ------ | ------------------ |
| AllProperties:IPrimitive | s            | false     | 0     | s        | s    | undefined    | string   | String | s                  |
| AllProperties:IPrimitive | i            | false     | 1     | i        | i    | undefined    | int      | Int    | i                  |
|                          | id           | false     | 2     | id       | id   | Id           | long     | Id     | id                 |

| s    | i   | id   |
| ---- | --- | ---- |
| str0 | 100 | 0x15 |
| str0 | 100 | 0x18 |
| str0 | 100 | 0x19 |
| str1 | 101 | 0x15 |
| str1 | 101 | 0x18 |
| str1 | 101 | 0x19 |
| str2 | 102 | 0x15 |
| str2 | 102 | 0x18 |
| str2 | 102 | 0x19 |
| str3 | 103 | 0x15 |
| str3 | 103 | 0x18 |
| str3 | 103 | 0x19 |
| str4 | 104 | 0x15 |
| str4 | 104 | 0x18 |
| str4 | 104 | 0x19 |
| str5 | 105 | 0x15 |
| str5 | 105 | 0x18 |
| str5 | 105 | 0x19 |
| str6 | 106 | 0x15 |
| str6 | 106 | 0x18 |
| str6 | 106 | 0x19 |
| str7 | 107 | 0x15 |
| str7 | 107 | 0x18 |
| str7 | 107 | 0x19 |
| str8 | 108 | 0x15 |
| str8 | 108 | 0x18 |
| str8 | 108 | 0x19 |
| str9 | 109 | 0x15 |
| str9 | 109 | 0x18 |
| str9 | 109 | 0x19 |

# IdSet JOIN with SELECT parameters bound by name

- dataset: AllProperties.bim
- bindDouble factor, 10
- bindIdSet ids, [0x16]

```sql
SELECT e.d * :factor AS Scaled
FROM IdSet(:ids) v
JOIN aps.TestElement e ON e.ECInstanceId = v.id
```

| Scaled |
| ------ |
| 21     |

# IdSet JOIN with SELECT parameters bound by index

- dataset: AllProperties.bim
- bindDouble 1, 10
- bindIdSet 2, [0x16]

```sql
SELECT e.d * :factor AS Scaled
FROM IdSet(:ids) v
JOIN aps.TestElement e ON e.ECInstanceId = v.id
```

| Scaled |
| ------ |
| 21     |

# Testing FULL JOIN

- dataset: AllProperties.bim
- bindIdSet 1, [0x15, 0x18, 0x19]

```sql
SELECT
  e.s,
  e.i,
  v.id
FROM
  aps.TestElement e
  FULL JOIN IdSet (?) v ON e.ECInstanceId = v.id
```

| className                | accessString | generated | index | jsonName | name | extendedType | typeName | type   | originPropertyName |
| ------------------------ | ------------ | --------- | ----- | -------- | ---- | ------------ | -------- | ------ | ------------------ |
| AllProperties:IPrimitive | s            | false     | 0     | s        | s    | undefined    | string   | String | s                  |
| AllProperties:IPrimitive | i            | false     | 1     | i        | i    | undefined    | int      | Int    | i                  |
|                          | id           | false     | 2     | id       | id   | Id           | long     | Id     | id                 |

| s    | i   | id        |
| ---- | --- | --------- |
| str0 | 100 | undefined |
| str1 | 101 | 0x15      |
| str2 | 102 | undefined |
| str3 | 103 | undefined |
| str4 | 104 | 0x18      |
| str5 | 105 | 0x19      |
| str6 | 106 | undefined |
| str7 | 107 | undefined |
| str8 | 108 | undefined |
| str9 | 109 | undefined |

# Testing NATURAL JOIN

- dataset: AllProperties.bim
- bindIdSet 1, [0x15, 0x18, 0x19]
- errorDuringPrepare: true

```sql
SELECT e.S, e.i, v.id FROM aps.TestElement e NATURAL JOIN IdSet(?) v
```

# Testing JOIN

- dataset: AllProperties.bim
- bindIdSet 1, [0x15, 0x18, 0x19]

```sql
SELECT
  e.ECInstanceId,
  e.i,
  v.id
FROM
  aps.TestElement e
  JOIN IdSet (?) v ON e.ECInstanceId = v.id
```

| className                | accessString | generated | index | jsonName | name         | extendedType | typeName | type | originPropertyName |
| ------------------------ | ------------ | --------- | ----- | -------- | ------------ | ------------ | -------- | ---- | ------------------ |
|                          | ECInstanceId | false     | 0     | id       | ECInstanceId | Id           | long     | Id   | ECInstanceId       |
| AllProperties:IPrimitive | i            | false     | 1     | i        | i            | undefined    | int      | Int  | i                  |
|                          | id           | false     | 2     | id_1     | id           | Id           | long     | Id   | id                 |

| ECInstanceId | i   | id   |
| ------------ | --- | ---- |
| 0x15         | 101 | 0x15 |
| 0x18         | 104 | 0x18 |
| 0x19         | 105 | 0x19 |

# Testing by binding with hex ids

- dataset: AllProperties.bim
- bindIdSet 1, [0x15, 0x18, 0x19]

```sql
SELECT i FROM aps.TestElement,IdSet(?) where id = ECInstanceId
```

| className                | accessString | generated | index | jsonName | name | extendedType | typeName | type | originPropertyName |
| ------------------------ | ------------ | --------- | ----- | -------- | ---- | ------------ | -------- | ---- | ------------------ |
| AllProperties:IPrimitive | i            | false     | 0     | i        | i    | undefined    | int      | Int  | i                  |

| i   |
| --- |
| 101 |
| 104 |
| 105 |

# Testing by binding with decimal ids for ECSql Statement

- dataset: AllProperties.bim
- bindIdSet 1, [21, 24, 25]
- mode: Statement

```sql
SELECT i FROM aps.TestElement,IdSet(?) where id = ECInstanceId
```

| className                | accessString | generated | index | jsonName | name | extendedType | typeName | type | originPropertyName |
| ------------------------ | ------------ | --------- | ----- | -------- | ---- | ------------ | -------- | ---- | ------------------ |
| AllProperties:IPrimitive | i            | false     | 0     | i        | i    | undefined    | int      | Int  | i                  |

| i   |
| --- |
| 101 |
| 104 |
| 105 |

# Testing by binding with decimal ids for QueryReaders

`bindIdSet on QueryReaders only accepts valid (hex) Id64Strings. Binding a decimal id throws an ITwinError, so the reader fails to prepare.`

- dataset: AllProperties.bim
- bindIdSet 1, [21, 24, 25]
- mode: QueryReader
- errorDuringPrepare: true

```sql
SELECT i FROM aps.TestElement,ECVLib.IdSet(?) where id = ECInstanceId
```

# Testing IdSet following cte subquery

- dataset: AllProperties.bim
- bindIdSet 1, [0x15, 0x18, 0x19]

```sql
SELECT
  b
FROM
  (
    WITH
      cte (a, b) AS (
        SELECT ECInstanceId, i FROM aps.TestElement )  SELECT * FROM cte
  ),
  IdSet (?)
WHERE
  id = a
```

| className | accessString | generated | index | jsonName | name | extendedType | typeName | type |
| --------- | ------------ | --------- | ----- | -------- | ---- | ------------ | -------- | ---- |
|           | b            | true      | 0     | b        | b    | undefined    | int      | Int  |

| b   |
| --- |
| 101 |
| 104 |
| 105 |

# Testing cte subquery following IdSet

- dataset: AllProperties.bim
- bindIdSet 1, [0x15, 0x18, 0x19]

```sql
SELECT
  b
FROM
IdSet (?),
  (
    WITH
      cte (a, b) AS (
        SELECT ECInstanceId, i FROM aps.TestElement )  SELECT * FROM cte
  )
WHERE
  id = a
```

| className | accessString | generated | index | jsonName | name | extendedType | typeName | type |
| --------- | ------------ | --------- | ----- | -------- | ---- | ------------ | -------- | ---- |
|           | b            | true      | 0     | b        | b    | undefined    | int      | Int  |

| b   |
| --- |
| 101 |
| 104 |
| 105 |

# Testing nested CTE subquery following IdSet

- dataset: AllProperties.bim
- bindIdSet 1, [0x15, 0x18, 0x19]

```sql
SELECT
  b
FROM
ECVLib.IdSet (?),
( select * from (
    WITH
      cte (a, b) AS (
        SELECT ECInstanceId, i FROM aps.TestElement )  SELECT * FROM cte
  ))
WHERE
  id = a
```

| className | accessString | generated | index | jsonName | name | extendedType | typeName | type |
| --------- | ------------ | --------- | ----- | -------- | ---- | ------------ | -------- | ---- |
|           | b            | true      | 0     | b        | b    | undefined    | int      | Int  |

| b   |
| --- |
| 101 |
| 104 |
| 105 |

# Testing IdSet following nested CTE subquery

- dataset: AllProperties.bim
- bindIdSet 1, [0x15, 0x18, 0x19]

```sql
SELECT
  b
FROM
( select * from (
    WITH
      cte (a, b) AS (
        SELECT ECInstanceId, i FROM aps.TestElement )  SELECT * FROM cte
  )),
IdSet (?)
WHERE
  id = a
```

| className | accessString | generated | index | jsonName | name | extendedType | typeName | type |
| --------- | ------------ | --------- | ----- | -------- | ---- | ------------ | -------- | ---- |
|           | b            | true      | 0     | b        | b    | undefined    | int      | Int  |

| b   |
| --- |
| 101 |
| 104 |
| 105 |

# Testing IdSet following nested CTE without sub columns subquery

- dataset: AllProperties.bim
- bindIdSet 1, [0x15, 0x18, 0x19]

```sql
SELECT
  i
FROM
( select * from (
    WITH
      cte AS (
        SELECT ECInstanceId, i FROM aps.TestElement )  SELECT * FROM cte
  )),
IdSet (?)
WHERE
  id = ECInstanceId
```

| className                | accessString | generated | index | jsonName | name | extendedType | typeName |
| ------------------------ | ------------ | --------- | ----- | -------- | ---- | ------------ | -------- |
| AllProperties:IPrimitive | i            | false     | 0     | i        | i    | undefined    | int      |

| i   |
| --- |
| 101 |
| 104 |
| 105 |

# Testing CTE without sub columns subquery following IdSet

- dataset: AllProperties.bim
- bindIdSet 1, [0x15, 0x18, 0x19]

```sql
SELECT
  i
FROM
IdSet (?),
(
    WITH
      cte AS (
        SELECT ECInstanceId, i FROM aps.TestElement )  SELECT * FROM cte
  )
WHERE
  id = ECInstanceId
```

| className                | accessString | generated | index | jsonName | name | extendedType | typeName |
| ------------------------ | ------------ | --------- | ----- | -------- | ---- | ------------ | -------- |
| AllProperties:IPrimitive | i            | false     | 0     | i        | i    | undefined    | int      |

| i   |
| --- |
| 101 |
| 104 |
| 105 |


# Testing Abstract syntax with IdSet with space as schema name

- dataset: AllProperties.bim
- bindIdSet 1, [0x15, 0x18, 0x19]
- errorDuringPrepare: true

```sql
SELECT id FROM  .IdSet(?)
```

# Testing Abstract syntax with IdSet with empty schema name

- dataset: AllProperties.bim
- bindIdSet 1, [0x15, 0x18, 0x19]
- errorDuringPrepare: true

```sql
SELECT id FROM .IdSet(?)
```

# Testing Abstract syntax with IdSet with no arg list

- dataset: AllProperties.bim
- bindIdSet 1, [0x15, 0x18, 0x19]
- errorDuringPrepare: true

```sql
SELECT id FROM IdSet
```

# Testing Abstract syntax with IdSet with schema name but with no arg list

- dataset: AllProperties.bim
- bindIdSet 1, [0x15, 0x18, 0x19]
- errorDuringPrepare: true

```sql
SELECT id FROM ECVLib.IdSet
```

# Point lookup: id = literal returns single matching row

- dataset: AllProperties.bim

```sql
SELECT id FROM IdSet('[1,2,3,4,5]') WHERE id = 3
```

| className | accessString | generated | index | jsonName | name | extendedType | typeName | type | originPropertyName |
| --------- | ------------ | --------- | ----- | -------- | ---- | ------------ | -------- | ---- | ------------------ |
|           | id           | false     | 0     | id       | id   | Id           | long     | Id   | id                 |

| id  |
| --- |
| 0x3 |

# Point lookup: id = literal returns empty when id is not in set

- dataset: AllProperties.bim

```sql
SELECT id FROM IdSet('[1,2,3,4,5]') WHERE id = 10
```

| className | accessString | generated | index | jsonName | name | extendedType | typeName | type | originPropertyName |
| --------- | ------------ | --------- | ----- | -------- | ---- | ------------ | -------- | ---- | ------------------ |
|           | id           | false     | 0     | id       | id   | Id           | long     | Id   | id                 |

| id |
| -- |

# IN optimization: id IN (...) returns only matching ids

- dataset: AllProperties.bim

```sql
SELECT id FROM IdSet('[1,2,3,4,5,6,7,8,9,10]') WHERE id IN (3, 5, 7)
```

| className | accessString | generated | index | jsonName | name | extendedType | typeName | type | originPropertyName |
| --------- | ------------ | --------- | ----- | -------- | ---- | ------------ | -------- | ---- | ------------------ |
|           | id           | false     | 0     | id       | id   | Id           | long     | Id   | id                 |

| id  |
| --- |
| 0x3 |
| 0x5 |
| 0x7 |

# IN optimization: id IN (...) returns empty when no ids match

- dataset: AllProperties.bim

```sql
SELECT id FROM IdSet('[1,2,3]') WHERE id IN (10, 20)
```

| className | accessString | generated | index | jsonName | name | extendedType | typeName | type | originPropertyName |
| --------- | ------------ | --------- | ----- | -------- | ---- | ------------ | -------- | ---- | ------------------ |
|           | id           | false     | 0     | id       | id   | Id           | long     | Id   | id                 |

| id |
| -- |

# Point lookup: bindIdSet path returns single matching row

- dataset: AllProperties.bim
- bindIdSet 1, [0x1, 0x2, 0x3, 0x4, 0x5]

```sql
SELECT id FROM IdSet(?) WHERE id = 3
```

| className | accessString | generated | index | jsonName | name | extendedType | typeName | type | originPropertyName |
| --------- | ------------ | --------- | ----- | -------- | ---- | ------------ | -------- | ---- | ------------------ |
|           | id           | false     | 0     | id       | id   | Id           | long     | Id   | id                 |

| id  |
| --- |
| 0x3 |

# Point lookup: join form returns correct row for matching ECInstanceId

- dataset: AllProperties.bim

```sql
SELECT e.i FROM aps.TestElement e, IdSet('[21,24,25]') WHERE e.ECInstanceId = id AND id = 21
```

| className                | accessString | generated | index | jsonName | name | extendedType | typeName | type | originPropertyName |
| ------------------------ | ------------ | --------- | ----- | -------- | ---- | ------------ | -------- | ---- | ------------------ |
| AllProperties:IPrimitive | i            | false     | 0     | i        | i    | undefined    | int      | Int  | i                  |

| i   |
| --- |
| 101 |

# Empty array: IdSet with empty array returns no rows

- dataset: AllProperties.bim

```sql
SELECT id FROM IdSet('[]')
```

| className | accessString | generated | index | jsonName | name | extendedType | typeName | type | originPropertyName |
| --------- | ------------ | --------- | ----- | -------- | ---- | ------------ | -------- | ---- | ------------------ |
|           | id           | false     | 0     | id       | id   | Id           | long     | Id   | id                 |

| id |
| -- |

# Sorted deduplication: unsorted input with duplicates is returned sorted and deduped

- dataset: AllProperties.bim

```sql
SELECT id FROM IdSet('[50,10,30,20,40,10]')
```

| className | accessString | generated | index | jsonName | name | extendedType | typeName | type | originPropertyName |
| --------- | ------------ | --------- | ----- | -------- | ---- | ------------ | -------- | ---- | ------------------ |
|           | id           | false     | 0     | id       | id   | Id           | long     | Id   | id                 |

| id   |
| ---- |
| 0xa  |
| 0x14 |
| 0x1e |
| 0x28 |
| 0x32 |

# High-bit ids: bindIdSet returns ids at or above 0x8000000000000000

`Element ids reserved by schema synchronization start with 0xfffff6… SQLite stores them as negative 64-bit integers.`

- dataset: AllProperties.bim
- bindIdSet 1, [0x7fffff0000000001, 0x8000000000000001, 0xfffff60000000001]

```sql
SELECT id FROM IdSet(?)
```

| className | accessString | generated | index | jsonName | name | extendedType | typeName | type | originPropertyName |
| --------- | ------------ | --------- | ----- | -------- | ---- | ------------ | -------- | ---- | ------------------ |
|           | id           | false     | 0     | id       | id   | Id           | long     | Id   | id                 |

| id                 |
| ------------------ |
| 0x7fffff0000000001 |
| 0x8000000000000001 |
| 0xfffff60000000001 |

# High-bit ids: point lookup with id = ? returns the matching row

- dataset: AllProperties.bim
- bindIdSet 1, [0x7fffff0000000001, 0x8000000000000001, 0xfffff60000000001]
- bindId 2, 0xfffff60000000001

```sql
SELECT id FROM IdSet(?) WHERE id = ?
```

| className | accessString | generated | index | jsonName | name | extendedType | typeName | type | originPropertyName |
| --------- | ------------ | --------- | ----- | -------- | ---- | ------------ | -------- | ---- | ------------------ |
|           | id           | false     | 0     | id       | id   | Id           | long     | Id   | id                 |

| id                 |
| ------------------ |
| 0xfffff60000000001 |

# High-bit ids: id IN (...) returns the matching rows

- dataset: AllProperties.bim
- bindIdSet 1, [0x7fffff0000000001, 0x8000000000000001, 0xfffff60000000001]
- bindId 2, 0x8000000000000001
- bindId 3, 0xfffff60000000001

```sql
SELECT id FROM IdSet(?) WHERE id IN (?, ?)
```

| className | accessString | generated | index | jsonName | name | extendedType | typeName | type | originPropertyName |
| --------- | ------------ | --------- | ----- | -------- | ---- | ------------ | -------- | ---- | ------------------ |
|           | id           | false     | 0     | id       | id   | Id           | long     | Id   | id                 |

| id                 |
| ------------------ |
| 0x8000000000000001 |
| 0xfffff60000000001 |

# High-bit ids: a negative JSON integer is read as the id with the same bits

- dataset: AllProperties.bim

```sql
SELECT id FROM IdSet('[-1, 5]')
```

| className | accessString | generated | index | jsonName | name | extendedType | typeName | type | originPropertyName |
| --------- | ------------ | --------- | ----- | -------- | ---- | ------------ | -------- | ---- | ------------------ |
|           | id           | false     | 0     | id       | id   | Id           | long     | Id   | id                 |

| id                 |
| ------------------ |
| 0x5                |
| 0xffffffffffffffff |
