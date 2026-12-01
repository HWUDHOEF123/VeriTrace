import { Building2, Calendar, Lightbulb, MapPin, Package, User } from 'lucide-react';
import type { EntityType } from '../api/types';

const ENTITY_TYPE_ICONS = {
  Person: User,
  Organization: Building2,
  Location: MapPin,
  Object: Package,
  Event: Calendar,
  Concept: Lightbulb,
};

export function getEntityTypeColor(type: EntityType): string {
  return `var(--vt-entity-${type.toLowerCase()})`;
}

export function EntityTypeIcon({
  type,
  className = 'h-3.5 w-3.5',
}: {
  type: EntityType;
  className?: string;
}) {
  const Icon = ENTITY_TYPE_ICONS[type];
  return <Icon className={className} style={{ color: getEntityTypeColor(type) }} aria-hidden="true" />;
}
