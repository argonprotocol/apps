-- Provider credentials belong to the account rather than an individual server choice.
INSERT INTO Config (key, value)
SELECT 'digitalOceanAccount', json_extract(value, '$.digitalOcean')
FROM Config
WHERE key = 'serverAdd'
  AND value <> ''
  AND (
    json_extract(value, '$.digitalOcean.encryptedApiKey') IS NOT NULL
    OR json_extract(value, '$.digitalOcean.apiKey') IS NOT NULL
  )
ON CONFLICT(key) DO NOTHING;

UPDATE Config
SET value = json_set(value, '$.digitalOcean', json('{}'))
WHERE key = 'serverAdd'
  AND value <> ''
  AND json_type(value, '$.digitalOcean') = 'object';

-- Retain the installed server as the initial active record, including older SSH port naming.
INSERT INTO Config (key, value)
SELECT
  'servers',
  json_object(
    'activeId', 'initial',
    'records', json_array(json_object(
      'id', 'initial',
      'details', json_remove(
        json_patch(
          json_patch('{"type":"DigitalOcean","workDir":"~"}', value),
          json_object('sshPort', COALESCE(json_extract(value, '$.sshPort'), json_extract(value, '$.port')))
        ),
        '$.port'
      ),
      'serverAdd', json(COALESCE((SELECT NULLIF(value, '') FROM Config WHERE key = 'serverAdd'), '{}'))
    ))
  )
FROM Config
WHERE key = 'serverDetails'
  AND value <> ''
  AND COALESCE(json_extract(value, '$.ipAddress'), '') <> ''
ON CONFLICT(key) DO NOTHING;

DELETE FROM Config WHERE key = 'serverDetails';
