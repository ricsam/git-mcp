import { Spinner } from "./ui";

export function FullPageSpinner() {
  return (
    <div className="flex h-full min-h-[50vh] items-center justify-center">
      <Spinner className="size-7" />
    </div>
  );
}
