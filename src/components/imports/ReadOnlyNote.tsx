import { Icon, Row, Text } from '../../ui';

/** The line under an import form's card: the import only reads. */
export function ReadOnlyNote({ folder }: { folder: boolean }) {
  return (
    <Row justify="center" gap={1.5}>
      <Text tone="tertiary">
        <Icon name="circleCheck" size={13} />
      </Text>
      <Text size="sm" tone="tertiary">
        {folder
          ? 'Read-only. Your files are not changed.'
          : 'Read-only clone. Your repository is not changed.'}
      </Text>
    </Row>
  );
}
