import test from 'node:test';
import assert from 'node:assert/strict';
import {buildDashboardData} from './dashboard.js';

test('dashboard summary sorts only published upcoming events and open deadlines', () => {
  const result = buildDashboardData({
    events: [
      {id: 'later', shortTitle: 'Later', date: '2026-10-10', published: true},
      {id: 'past', shortTitle: 'Past', date: '2026-10-02', published: true},
      {id: 'draft', shortTitle: 'Draft', date: '2026-10-04', published: false}
    ],
    tasks: [
      {id: 'soon', title: 'Due today', due: '2026-10-03', status: 'upcoming'},
      {id: 'late', title: 'Overdue', due: '2026-10-02', status: 'upcoming'},
      {id: 'done', title: 'Complete', due: '2026-10-01', status: 'completed'},
      {id: 'review', title: 'Awaiting review', due: '2026-10-04', status: 'review'}
    ],
    credits: [],
    changes: [{status: 'pending'}],
    invitations: [{direction: 'incoming', status: 'pending'}]
  });

  assert.deepEqual(result.upcomingEvents.map(event => event.id), ['later']);
  assert.deepEqual(result.upcomingTasks.map(task => task.id), ['late', 'soon']);
  assert.equal(result.openTaskCount, 2);
  assert.equal(result.overdueTaskCount, 1);
  assert.equal(result.deadlinesSoonCount, 1);
  assert.equal(result.completedTaskCount, 1);
  assert.equal(result.awaitingReviewCount, 1);
  assert.equal(result.notificationCount, 2);
});

test('dashboard activity chart and recent activity reflect the credit ledger', () => {
  const result = buildDashboardData({
    tasks: [{id: 'task-a', eventId: 'event-a', title: 'Prepare a demo'}],
    events: [{id: 'event-a', shortTitle: 'Campus demo'}],
    credits: [
      {taskId: 'task-a', day: '2026-10-03'},
      {taskId: 'historical', day: '2026-10-01'},
      {taskId: 'older', day: '2026-09-20'},
      {taskId: 'future', day: '2026-10-04'}
    ]
  });

  assert.equal(result.activityByDay.length, 7);
  assert.deepEqual(result.activityByDay.find(day => day.day === '2026-10-03'), {
    day: '2026-10-03',
    count: 1
  });
  assert.deepEqual(result.recentActivity, [
    {day: '2026-10-03', title: 'Prepare a demo', eventTitle: 'Campus demo'},
    {day: '2026-10-01', title: 'Campus contribution recorded', eventTitle: ''}
  ]);
});

test('dashboard calculations tolerate missing or malformed collections without mutating state', () => {
  const state = {events: [{published: true, date: 'not-a-date'}], tasks: null};
  const before = structuredClone(state);

  const result = buildDashboardData(state);

  assert.equal(result.upcomingEvents.length, 0);
  assert.equal(result.openTaskCount, 0);
  assert.equal(result.activityByDay.every(day => day.count === 0), true);
  assert.deepEqual(state, before);
});
