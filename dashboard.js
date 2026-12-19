import {DEMO_DAY} from './domain.js';

function isDay(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(`${value}T12:00:00Z`));
}

function shiftDay(day, offset) {
  const date = new Date(`${day}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
}

export function buildDashboardData(state, through = DEMO_DAY) {
  const dateThrough = isDay(through) ? through : DEMO_DAY;
  const events = Array.isArray(state?.events) ? state.events : [];
  const tasks = Array.isArray(state?.tasks) ? state.tasks : [];
  const credits = Array.isArray(state?.credits) ? state.credits : [];
  const changes = Array.isArray(state?.changes) ? state.changes : [];
  const invitations = Array.isArray(state?.invitations) ? state.invitations : [];
  const taskById = new Map(tasks.filter(task => task && typeof task === 'object').map(task => [task.id, task]));
  const eventById = new Map(events.filter(event => event && typeof event === 'object').map(event => [event.id, event]));
  const publishedEvents = events.filter(event => event?.published === true && isDay(event.date));
  const upcomingEvents = publishedEvents
    .filter(event => event.date >= dateThrough)
    .sort((a, b) => a.date.localeCompare(b.date));
  const activeTasks = tasks.filter(task => task && !['completed', 'review'].includes(task.status));
  const upcomingTasks = activeTasks
    .filter(task => isDay(task.due))
    .sort((a, b) => a.due.localeCompare(b.due));
  const completedTasks = tasks.filter(task => task?.status === 'completed');
  const awaitingReview = tasks.filter(task => task?.status === 'review');
  const pendingChanges = changes.filter(change => change?.status === 'pending');
  const pendingInvitations = invitations.filter(invitation =>
    invitation?.direction === 'incoming' && invitation.status === 'pending'
  );
  const activityByDay = Array.from({length: 7}, (_, index) => {
    const day = shiftDay(dateThrough, index - 6);
    return {
      day,
      count: credits.filter(credit => credit?.day === day).length
    };
  });
  const recentActivity = credits
    .filter(credit => isDay(credit?.day) && credit.day <= dateThrough && credit.day >= shiftDay(dateThrough, -6))
    .sort((a, b) => b.day.localeCompare(a.day))
    .slice(0, 4)
    .map(credit => {
      const task = taskById.get(credit.taskId);
      return {
        day: credit.day,
        title: task?.title || 'Campus contribution recorded',
        eventTitle: eventById.get(task?.eventId)?.shortTitle || ''
      };
    });

  return {
    upcomingEvents,
    upcomingTasks,
    openTaskCount: activeTasks.length,
    overdueTaskCount: upcomingTasks.filter(task => task.due < dateThrough).length,
    deadlinesSoonCount: upcomingTasks.filter(task => task.due >= dateThrough && task.due <= shiftDay(dateThrough, 7)).length,
    completedTaskCount: completedTasks.length,
    awaitingReviewCount: awaitingReview.length,
    pendingChanges,
    pendingInvitations,
    notificationCount: pendingChanges.length + pendingInvitations.length,
    activityByDay,
    recentActivity
  };
}
