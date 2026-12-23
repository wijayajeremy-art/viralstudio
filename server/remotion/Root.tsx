import React from 'react';
import { Composition } from 'remotion';
import { Reel, type ReelProps } from './Reel';

const FPS = 30;
const defaults: ReelProps = {
  videoSrc: '',
  duration: 5,
  words: [],
  pops: [],
  accent: '#b5683f',
  pop: '#f3dc8a',
  captionY: 0.72,
};

export const Root: React.FC = () => (
  <Composition
    id="Reel"
    component={Reel}
    fps={FPS}
    width={1080}
    height={1920}
    durationInFrames={Math.round(defaults.duration * FPS)}
    defaultProps={defaults}
    calculateMetadata={({ props }) => ({ durationInFrames: Math.max(1, Math.round(props.duration * FPS)) })}
  />
);
