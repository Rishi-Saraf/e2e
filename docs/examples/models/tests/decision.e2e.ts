import { test } from '@e2e-dev/web';
import { expect } from 'e2e';

test('adds a todo', async ({ screen, agent }) => {
  await screen.navigate('/todos');
  await agent.act('Add a todo named Buy coffee.');
  await expect(screen.getByTestId('todo')).toContainText('Buy coffee');
  await agent.assert('The todo list contains Buy coffee.');
});
